// Builds the search index from the configured sources (see sources.js). Each source is re-read
// only when it has changed since last time. Source databases are opened read-only, and folder
// sources are only ever read.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { ADAPTERS } from './sources.js';
import { config } from './db.js';

/** A folder's signature: every text file's path, size and modification time. */
function folderSignature(dir) {
  const h = crypto.createHash('sha1');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.')) continue;
      const p = `${d}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else { const st = fs.statSync(p); h.update(`${p}:${st.size}:${Math.floor(st.mtimeMs)}\n`); }
    }
  };
  walk(dir);
  return h.digest('hex');
}

function signature(file) {
  const parts = [];
  for (const f of [file, `${file}-wal`]) {
    try { const s = fs.statSync(f); parts.push(`${s.size}:${Math.floor(s.mtimeMs)}`); } catch { parts.push('-'); }
  }
  return parts.join('|');
}

export const textHash = (text) =>
  crypto.createHash('sha1').update(String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).digest('hex');

/** Where a source lives: an override saved in data/config.json, or the sources file. */
export function adapterFile(a) {
  return config().paths[a.app] || a.file || a.dir;
}

/** Re-read every app whose data changed. Returns a status row per app. */
export function refreshIndex(db, { force = false, only = null } = {}) {
  const report = [];
  for (const a of ADAPTERS) {
    if (only && a.app !== only) continue;
    const file = adapterFile(a);
    const state = db.prepare('SELECT * FROM app_state WHERE app = ?').get(a.app);
    if (!file || !fs.existsSync(file)) {
      setState(db, a.app, null, state?.item_count ?? 0, `Couldn't find it at ${file || '(no path set)'}`);
      report.push({ app: a.app, label: a.label, changed: false, error: 'missing' });
      continue;
    }
    const isFolder = Boolean(a.readFolder);
    const sig = isFolder ? folderSignature(file) : signature(file);
    if (!force && state && state.sig === sig && !state.error) { report.push({ app: a.app, label: a.label, changed: false }); continue; }
    try {
      let data;
      if (isFolder) {
        data = a.readFolder(file);
      } else {
        const src = new DatabaseSync(file, { readOnly: true });
        try {
          const tables = new Set(src.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
          const q = (sql, ...params) => src.prepare(sql).all(...params);
          data = a.read(q, (t) => tables.has(t));
        } finally { src.close(); }
      }
      const n = writeApp(db, a.app, data);
      setState(db, a.app, sig, n, null);
      report.push({ app: a.app, label: a.label, changed: true, items: n });
    } catch (e) {
      setState(db, a.app, null, state?.item_count ?? 0, e.message);
      report.push({ app: a.app, label: a.label, changed: false, error: e.message });
    }
  }
  return report;
}

function setState(db, app, sig, count, error) {
  db.prepare(`INSERT INTO app_state (app, sig, indexed_at, item_count, error) VALUES (?, ?, CURRENT_TIMESTAMP, ?, ?)
              ON CONFLICT (app) DO UPDATE SET sig = excluded.sig, indexed_at = excluded.indexed_at, item_count = excluded.item_count, error = excluded.error`)
    .run(app, sig, count, error);
}

function writeApp(db, app, { items, containers, links }) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM items_fts WHERE rowid IN (SELECT id FROM items WHERE app = ?)').run(app);
    db.prepare('DELETE FROM item_container WHERE item_id IN (SELECT id FROM items WHERE app = ?)').run(app);
    db.prepare('DELETE FROM links WHERE app = ?').run(app);

    const oldItems = new Map(db.prepare('SELECT id, kind, ref FROM items WHERE app = ?').all(app).map((r) => [`${r.kind}:${r.ref}`, r.id]));
    const oldConts = new Map(db.prepare('SELECT id, ref FROM containers WHERE app = ?').all(app).map((r) => [r.ref, r.id]));

    const contId = new Map();
    const upCont = db.prepare(`INSERT INTO containers (app, kind, ref, name, description) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (app, ref) DO UPDATE SET kind = excluded.kind, name = excluded.name, description = excluded.description RETURNING id`);
    for (const c of containers) {
      contId.set(c.ref, upCont.get(app, c.kind, c.ref, c.name || '', c.description || '').id);
      oldConts.delete(c.ref);
    }
    const delCont = db.prepare('DELETE FROM containers WHERE id = ?');
    for (const id of oldConts.values()) delCont.run(id);

    const upItem = db.prepare(`INSERT INTO items (app, kind, ref, voice, title, text, short, extra, place, date, author, hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (app, kind, ref) DO UPDATE SET voice = excluded.voice, title = excluded.title, text = excluded.text, short = excluded.short,
        extra = excluded.extra, place = excluded.place, date = excluded.date, author = excluded.author, hash = excluded.hash RETURNING id`);
    const insFts = db.prepare('INSERT INTO items_fts (rowid, title, text, extra) VALUES (?, ?, ?, ?)');
    const insIc = db.prepare('INSERT OR IGNORE INTO item_container (item_id, container_id) VALUES (?, ?)');
    const itemId = new Map();
    for (const it of items) {
      const text = String(it.text ?? '').trim();
      if (!text) continue;
      const key = `${it.kind}:${it.ref}`;
      if (itemId.has(key)) continue;
      const title = String(it.title ?? '');
      const extra = String(it.extra ?? '');
      const id = upItem.get(app, it.kind, String(it.ref), it.voice, title, text, it.short || null, extra, String(it.place ?? ''),
        it.date || null, it.author || null, textHash(text)).id;
      itemId.set(key, id);
      oldItems.delete(key);
      insFts.run(id, [title, it.author || ''].filter(Boolean).join(' '), text, extra);
      for (const c of it.in || []) if (contId.has(c)) insIc.run(id, contId.get(c));
    }
    const delItem = db.prepare('DELETE FROM items WHERE id = ?');
    for (const id of oldItems.values()) delItem.run(id);

    const insLink = db.prepare('INSERT INTO links (app, a, b, kind, reason, weight) VALUES (?, ?, ?, ?, ?, ?)');
    for (const l of links) {
      const a = itemId.get(l.a), b = itemId.get(l.b);
      if (a && b && a !== b) insLink.run(app, a, b, l.kind || 'link', l.reason || '', l.weight ?? 1);
    }
    db.exec('COMMIT');
    return itemId.size;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
