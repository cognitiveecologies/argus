// Where Argus reads from. A *source* is one database or folder, named in argus.sources.json
// (see argus.sources.example.json). Each source uses an *adapter* that turns it into plain rows:
//   items:      { kind, ref, voice, title, text, short?, extra?, place?, date?, author?, in?: [containerRef] }
//   containers: { ref, kind, name, description? }
//   links:      { a, b, kind, reason?, weight? }   (a and b are "kind:ref" item keys)
// voice: 'mine' = the person's own words; 'condensed' = written by an AI from their material;
//        'reading' = other people's words (quotes, highlights, found texts).
//
// Three kinds of adapter:
//   - built in: one per companion app published alongside Argus (Pocket, Connections, The Porch,
//     Resurface, Worldbuilder, Tracks, Appception, Portfolio, Mind Garden). SQLite, read-only.
//   - generic:  "sql" (any SQLite database, queries written in the config) and "markdown"
//     (a folder of .md/.txt files, such as an Obsidian vault).
//   - your own: a path to a .js module exporting { label, read(q, has) } for a SQLite source,
//     or { label, readFolder(dir, options) } for anything else.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from './db.js';

const J = (s, d = []) => { try { return JSON.parse(s) ?? d; } catch { return d; } };
const day = (s) => (s ? String(s).slice(0, 10) : null);
const join = (...parts) => parts.filter((p) => p && String(p).trim()).join('\n\n');

/** Cut long text into passages on paragraph breaks, keeping character offsets. */
export function chunk(text, max = 1600) {
  text = String(text ?? '');
  const paras = [];
  const re = /\n\s*\n/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) { paras.push([last, m.index]); last = m.index + m[0].length; }
  paras.push([last, text.length]);
  const pieces = [];
  for (const [s, e] of paras) {
    if (!text.slice(s, e).trim()) continue;
    let p = s;
    while (e - p > max) {
      let cut = text.lastIndexOf('. ', p + max);
      if (cut <= p + max * 0.4) cut = text.lastIndexOf(' ', p + max);
      cut = cut <= p ? p + max : cut + 1;
      pieces.push([p, cut]);
      p = cut;
    }
    if (text.slice(p, e).trim()) pieces.push([p, e]);
  }
  const out = [];
  let cur = null;
  for (const [s, e] of pieces) {
    if (cur && e - cur[0] <= max) cur[1] = e;
    else { if (cur) out.push(cur); cur = [s, e]; }
  }
  if (cur) out.push(cur);
  return out.map(([s, e]) => ({ start: s, end: e, text: text.slice(s, e).trim() })).filter((c) => c.text);
}

/** Push a long text as numbered passages. Returns the chunks (with keys) for linking. */
function pushChunks(items, base, text, max) {
  const cs = chunk(text, max);
  return cs.map((c, i) => {
    const ref = cs.length === 1 ? String(base.ref) : `${base.ref}#${i + 1}`;
    items.push({ ...base, ref, text: c.text, title: base.title && cs.length > 1 ? `${base.title} (part ${i + 1} of ${cs.length})` : base.title });
    return { ...c, key: `${base.kind}:${ref}` };
  });
}

const BUILTIN = [
  {
    app: 'mindgarden', label: 'Mind Garden',
    read(q) {
      const items = [], containers = [], links = [];
      const secs = new Map(q('SELECT id, parent_id, title, intro_md FROM section WHERE archived_at IS NULL').map((s) => [s.id, s]));
      const secName = (id) => {
        const names = [];
        for (let s = secs.get(id), n = 0; s && n < 6; s = secs.get(s.parent_id), n++) names.unshift(s.title);
        return names.join(' › ');
      };
      for (const s of secs.values()) containers.push({ ref: `section:${s.id}`, kind: 'section', name: secName(s.id), description: (s.intro_md || '').slice(0, 300) });

      const entrySec = new Map();
      for (const e of q('SELECT id, section_id, title, body_md, authors_json, concepts_json, era_label FROM entry WHERE archived_at IS NULL')) {
        entrySec.set(e.id, e.section_id);
        items.push({ kind: 'textbook entry', ref: e.id, voice: 'condensed', title: e.title, text: e.body_md || '',
          extra: [...J(e.concepts_json), ...J(e.authors_json)].join(', '), place: secName(e.section_id), in: [`section:${e.section_id}`] });
      }
      for (const o of q('SELECT id, section_id, title, gist, created_at FROM own_entry WHERE archived_at IS NULL')) {
        items.push({ kind: 'my idea (gist)', ref: o.id, voice: 'condensed', title: o.title, text: o.gist || o.title,
          place: secName(o.section_id), date: day(o.created_at), in: o.section_id ? [`section:${o.section_id}`] : [] });
      }

      const margins = new Map();
      for (const m of q('SELECT source_id, char_start, char_end, entry_id, own_entry_id, gist FROM margin WHERE archived_at IS NULL')) {
        if (!margins.has(m.source_id)) margins.set(m.source_id, []);
        margins.get(m.source_id).push(m);
      }
      for (const s of q("SELECT id, kind, title, text_md, written_on, created_at FROM source WHERE archived_at IS NULL AND kind IN ('mine','found')")) {
        const mine = s.kind === 'mine';
        const cs = pushChunks(items, { kind: mine ? 'note' : 'found text', ref: s.id, voice: mine ? 'mine' : 'reading',
          title: s.title || '', date: day(s.written_on || s.created_at) }, s.text_md);
        // A margin note ties a stretch of their text to the textbook entry it bears on.
        for (const m of margins.get(s.id) || []) {
          const c = cs.find((x) => m.char_start < x.end && m.char_end > x.start);
          if (!c) continue;
          if (m.entry_id) links.push({ a: c.key, b: `textbook entry:${m.entry_id}`, kind: 'margin', reason: m.gist || '', weight: 0.9 });
          if (m.own_entry_id) links.push({ a: c.key, b: `my idea (gist):${m.own_entry_id}`, kind: 'margin', reason: m.gist || '', weight: 0.9 });
        }
      }

      const quoteSecs = new Map();
      for (const r of q('SELECT quote_id, entry_id FROM quote_entry WHERE archived_at IS NULL')) {
        const sec = entrySec.get(r.entry_id);
        if (sec == null) continue;
        if (!quoteSecs.has(r.quote_id)) quoteSecs.set(r.quote_id, new Set());
        quoteSecs.get(r.quote_id).add(`section:${sec}`);
        links.push({ a: `quote:${r.quote_id}`, b: `textbook entry:${r.entry_id}`, kind: 'quoted under', weight: 0.5 });
      }
      for (const x of q('SELECT id, text, author, work, locator, note_text, gloss, concepts_json, read_at FROM quote WHERE archived_at IS NULL')) {
        items.push({ kind: 'quote', ref: x.id, voice: 'reading', title: x.work || '', author: x.author || '',
          text: join(x.text, x.note_text ? `My note: ${x.note_text}` : ''), extra: join(J(x.concepts_json).join(', '), x.gloss),
          place: x.locator || '', date: day(x.read_at), in: [...(quoteSecs.get(x.id) || [])] });
      }
      return { items, containers, links };
    },
  },

  {
    app: 'pocket', label: 'Pocket',
    read(q) {
      const items = [], containers = [], links = [];
      const pockets = new Map(q('SELECT id, name, description FROM pockets WHERE archived_at IS NULL').map((p) => [p.id, p]));
      for (const p of pockets.values()) containers.push({ ref: `pocket:${p.id}`, kind: 'pocket', name: p.name, description: p.description || '' });
      const stars = new Map();
      for (const c of q('SELECT id, name, blurb, star_ids FROM constellations')) {
        containers.push({ ref: `constellation:${c.id}`, kind: 'constellation', name: c.name, description: c.blurb || '' });
        for (const sid of J(c.star_ids)) {
          if (!stars.has(sid)) stars.set(sid, []);
          stars.get(sid).push(`constellation:${c.id}`);
        }
      }
      const enrich = new Map(q('SELECT scrap_id, summary, tags FROM enrichment').map((e) => [e.scrap_id, e]));
      const lists = new Map();
      for (const l of q('SELECT scrap_id, name, detail FROM list_items ORDER BY scrap_id, position')) {
        if (!lists.has(l.scrap_id)) lists.set(l.scrap_id, []);
        lists.get(l.scrap_id).push(`- ${l.name}${l.detail ? `: ${l.detail}` : ''}`);
      }
      const live = new Set();
      for (const s of q('SELECT id, pocket_id, title, body, note, source_url, created_at FROM scraps WHERE deleted_at IS NULL')) {
        const e = enrich.get(s.id);
        const text = join(s.body, s.note ? `Note: ${s.note}` : '', lists.has(s.id) && !s.body ? lists.get(s.id).join('\n') : '');
        if (!text.trim() && !s.title) continue;
        live.add(s.id);
        pushChunks(items, { kind: 'scrap', ref: s.id, voice: 'mine', title: s.title || '', extra: join(J(e?.tags).join(', '), e?.summary),
          place: pockets.get(s.pocket_id)?.name || '', date: day(s.created_at),
          in: [...(pockets.has(s.pocket_id) ? [`pocket:${s.pocket_id}`] : []), ...(stars.get(s.id) || [])] }, text || s.title, 2400);
      }
      for (const e of q('SELECT a, b, weight FROM map_edges WHERE weight >= 0.72')) {
        if (live.has(e.a) && live.has(e.b)) links.push({ a: `scrap:${e.a}`, b: `scrap:${e.b}`, kind: 'near in meaning', weight: Math.min(1, (e.weight - 0.5) * 2) });
      }
      return { items, containers, links };
    },
  },

  {
    app: 'tracks', label: 'Tracks',
    read(q) {
      const items = [], containers = [];
      const magics = new Map(q('SELECT id, name, description FROM magic').map((m) => [m.id, m]));
      for (const m of magics.values()) {
        containers.push({ ref: `magic:${m.id}`, kind: 'magic', name: m.name, description: m.description || '' });
        if (m.description) items.push({ kind: 'magic', ref: m.id, voice: 'mine', title: m.name, text: m.description, in: [`magic:${m.id}`] });
      }
      for (const s of q("SELECT id, magic_id, name, description, first_seen FROM skill WHERE status != 'merged'")) {
        items.push({ kind: 'skill', ref: s.id, voice: 'condensed', title: s.name, text: s.description || s.name,
          place: magics.get(s.magic_id)?.name || '', date: day(s.first_seen), in: magics.has(s.magic_id) ? [`magic:${s.magic_id}`] : [] });
      }
      for (const d of q('SELECT date, transcript FROM day WHERE transcript IS NOT NULL')) {
        pushChunks(items, { kind: 'evening talk-through', ref: d.date, voice: 'mine', title: `Day ${d.date}`, date: d.date }, d.transcript);
      }
      for (const b of q("SELECT id, date, label, note FROM time_block WHERE note IS NOT NULL AND note != ''")) {
        items.push({ kind: 'time block', ref: b.id, voice: 'mine', title: b.label || '', text: b.note, date: b.date });
      }
      for (const s of q("SELECT s.id, s.date, s.evidence, k.name FROM skill_sighting s JOIN skill k ON k.id = s.skill_id WHERE s.evidence IS NOT NULL AND s.evidence != ''")) {
        items.push({ kind: 'skill sighting', ref: s.id, voice: 'mine', title: s.name, text: s.evidence, date: s.date });
      }
      return { items, containers, links: [] };
    },
  },

  {
    app: 'connections', label: 'Connections',
    read(q) {
      const items = [], containers = [], links = [];
      for (const c of q('SELECT id, kind, title FROM canvases')) containers.push({ ref: `canvas:${c.id}`, kind: 'canvas', name: c.title || 'Untitled canvas' });
      const on = new Map();
      for (const p of q('SELECT canvas_id, atom_id FROM placements')) {
        if (!on.has(p.atom_id)) on.set(p.atom_id, new Set());
        on.get(p.atom_id).add(`canvas:${p.canvas_id}`);
      }
      const names = new Map(containers.map((c) => [c.ref, c.name]));
      for (const a of q("SELECT id, kind, text, created_at FROM atoms WHERE archived_at IS NULL AND text IS NOT NULL AND text != ''")) {
        const cs = [...(on.get(a.id) || [])];
        items.push({ kind: 'mind map note', ref: a.id, voice: 'mine', title: '', text: a.text, place: cs.map((c) => names.get(c)).join(', '), date: day(a.created_at), in: cs });
      }
      for (const e of q('SELECT from_atom, to_atom, type, note, weight FROM edges')) {
        links.push({ a: `mind map note:${e.from_atom}`, b: `mind map note:${e.to_atom}`, kind: e.type || 'link', reason: e.note || '' });
      }
      return { items, containers, links };
    },
  },

  {
    app: 'worldbuilder', label: 'World Builder',
    read(q) {
      const items = [], containers = [], links = [];
      const layers = new Map(q('SELECT id, name FROM layer').map((l) => [l.id, l.name]));
      for (const [id, name] of layers) containers.push({ ref: `layer:${id}`, kind: 'story layer', name });
      for (const n of q('SELECT id, type, title, body, layer_id, t_label, updated_at FROM node WHERE archived_at IS NULL')) {
        items.push({ kind: `world ${n.type || 'note'}`, ref: n.id, voice: 'mine', title: n.title || '', text: n.body || n.title || '',
          place: join(layers.get(n.layer_id), n.t_label).replace(/\n\n/g, ' · '), date: day(n.updated_at), in: layers.has(n.layer_id) ? [`layer:${n.layer_id}`] : [] });
      }
      const kinds = new Map(items.map((i) => [String(i.ref), i.kind]));
      for (const e of q('SELECT from_node, to_node, rel, note FROM edge')) {
        const ka = kinds.get(String(e.from_node)), kb = kinds.get(String(e.to_node));
        if (ka && kb) links.push({ a: `${ka}:${e.from_node}`, b: `${kb}:${e.to_node}`, kind: e.rel || 'link', reason: e.note || '' });
      }
      return { items, containers, links };
    },
  },

  {
    app: 'porch', label: 'The Porch',
    read(q) {
      const items = [], containers = [];
      const boards = new Map(q("SELECT id, name, vibe_description FROM boards WHERE archived_at IS NULL AND name NOT LIKE 'deleted%'").map((b) => [b.id, b]));
      for (const b of boards.values()) containers.push({ ref: `board:${b.id}`, kind: 'board', name: b.name, description: b.vibe_description || '' });
      for (const i of q("SELECT id, board_id, text, text_en, created_at FROM items WHERE type = 'idea'")) {
        if (!boards.has(i.board_id)) continue;
        const text = i.text_en && i.text_en !== i.text ? join(i.text, i.text_en) : i.text || i.text_en;
        if (!text) continue;
        items.push({ kind: 'idea', ref: i.id, voice: 'mine', title: '', text, place: boards.get(i.board_id).name, date: day(i.created_at), in: [`board:${i.board_id}`] });
      }
      for (const n of q('SELECT id, text, created_at FROM notepad_notes')) {
        if (n.text && n.text.trim()) pushChunks(items, { kind: 'notepad note', ref: n.id, voice: 'mine', title: '', date: day(n.created_at) }, n.text);
      }
      return { items, containers, links: [] };
    },
  },

  {
    app: 'resurface', label: 'Resurface',
    read(q) {
      const items = [];
      const KIND = { readwise: 'highlight', obsidian: 'vault note', upload: 'uploaded text' };
      for (const p of q(`SELECT p.id, p.text, p.heading_path, s.origin, s.title, s.author, s.created_at
                         FROM passages p JOIN sources s ON s.id = p.source_id`)) {
        if (!p.text || !p.text.trim()) continue;
        items.push({ kind: KIND[p.origin] || p.origin, ref: p.id, voice: 'reading', title: p.title || '', author: p.author || '',
          text: p.text, place: p.heading_path || '', date: day(p.created_at) });
      }
      return { items, containers: [], links: [] };
    },
  },

  {
    // Added so the one search can see the writing Appception keeps. Appception's own database is only read, as for every app here.
    app: 'appception', label: 'Appception',
    read(q, has) {
      const items = [], containers = [], seen = new Set();
      if (!has('documents')) return { items, containers, links: [] };
      // Past applications and answers as the writer wrote them. CVs and generated applications are not the writer's own words.
      for (const d of q("SELECT id, project, application, title, type, written_at, body FROM documents WHERE kind IN ('writing', 'interview')")) {
        if (!d.body || !d.body.trim()) continue;
        const proj = String(d.project || '').trim();
        const cref = `project:${proj || '(none)'}`;
        if (!seen.has(cref)) { seen.add(cref); containers.push({ ref: cref, kind: 'project', name: proj || '(no project)' }); }
        // The application's outcome is deliberately not carried: it is not part of what was written.
        pushChunks(items, { kind: String(d.type || '').trim() || 'application writing', ref: d.id, voice: 'mine',
          title: d.title || d.application || '', place: [proj, d.application].filter(Boolean).join(' · '), date: day(d.written_at), in: [cref] }, d.body);
      }
      return { items, containers, links: [] };
    },
  },

  {
    // The main profile's projects as typed into Portfolio. Material imported from Appception or from this index is left out
    // (it would only come back as duplicates), and so is anything Claude wrote for an entry or blurb. Other profiles are left out.
    app: 'portfolio', label: 'Portfolio',
    read(q, has) {
      const items = [], containers = [];
      if (!has('projects') || !has('items') || !has('users')) return { items, containers, links: [] };
      const mine = q('SELECT id FROM users WHERE is_default = 1 ORDER BY id LIMIT 1')[0];
      if (!mine) return { items, containers, links: [] };
      for (const p of q('SELECT id, title, subtitle, summary FROM projects WHERE user_id = ?', mine.id)) {
        const cref = `project:${p.id}`;
        containers.push({ ref: cref, kind: 'project', name: p.title, description: p.subtitle || '' });
        if (p.summary && p.summary.trim()) items.push({ kind: 'project summary', ref: p.id, voice: 'mine', title: p.title, text: p.summary, in: [cref] });
      }
      const ok = new Set(containers.map((c) => c.ref));
      for (const i of q(`SELECT i.id, i.project_id, i.item_type, i.title, i.body, i.caption FROM items i
                         WHERE i.source = 'manual' AND TRIM(i.body) <> ''`)) {
        const cref = `project:${i.project_id}`;
        if (!ok.has(cref)) continue;
        // Press is other people's writing about the work.
        const voice = i.item_type === 'press' ? 'reading' : 'mine';
        pushChunks(items, { kind: `project ${i.item_type}`, ref: i.id, voice, title: i.title || '', in: [cref] }, i.body);
      }
      return { items, containers, links: [] };
    },
  },
];

/* ------------------------------ generic adapters ------------------------------ */

/**
 * "sql": any SQLite database, with the queries written in the config. Each entry in `items`
 * is one query whose columns are named after item fields (at least `ref` and `text`):
 *   { "kind": "highlight", "voice": "reading",
 *     "sql": "SELECT id AS ref, body AS text, book AS title, created_at AS date FROM highlights" }
 */
function sqlAdapter(spec) {
  return {
    read(q) {
      const items = [];
      for (const it of spec.items || []) {
        for (const r of q(it.sql)) {
          if (r.text == null || r.ref == null) continue;
          pushChunks(items, { kind: it.kind || 'passage', ref: String(r.ref), voice: it.voice || 'mine', title: r.title || '',
            author: r.author || '', place: r.place || '', date: day(r.date), extra: r.extra || '' }, String(r.text));
        }
      }
      return { items, containers: [], links: [] };
    },
  };
}

const TEXT_FILE = /\.(md|markdown|txt)$/i;

/** Every text file under `dir`, skipping hidden folders and anything in `skip`. */
function walk(dir, skip, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || skip.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, skip, out);
    else if (TEXT_FILE.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * "markdown": a folder of notes. Each top-level subfolder becomes a collection. Front matter
 * (`title`, `author`, `date`/`created`) is used when present; the rest of the file is the text.
 */
function markdownAdapter(spec) {
  return {
    readFolder(dir) {
      const items = [], containers = [], seen = new Set();
      for (const file of walk(dir, new Set(spec.skip || []))) {
        const rel = path.relative(dir, file);
        let raw = fs.readFileSync(file, 'utf8');
        const meta = {};
        const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
        if (fm) {
          for (const line of fm[1].split(/\r?\n/)) {
            const m = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
            if (m) meta[m[1].toLowerCase()] = m[2].replace(/^["']|["']$/g, '');
          }
          raw = raw.slice(fm[0].length);
        }
        const folder = rel.includes(path.sep) ? rel.split(path.sep)[0] : null;
        const cref = folder ? `folder:${folder}` : null;
        if (cref && !seen.has(cref)) { seen.add(cref); containers.push({ ref: cref, kind: 'folder', name: folder }); }
        const stat = fs.statSync(file);
        pushChunks(items, { kind: spec.kind || 'note', ref: rel, voice: meta.voice || spec.voice || 'mine',
          title: meta.title || path.basename(file).replace(TEXT_FILE, ''), author: meta.author || '',
          place: folder || '', date: day(meta.date || meta.created || stat.mtime.toISOString()), in: cref ? [cref] : [] }, raw);
      }
      return { items, containers, links: [] };
    },
  };
}

/* ------------------------------ configuration ------------------------------ */

/** The sources file: argus.sources.json if present (or $ARGUS_SOURCES), else the bundled example. */
export function sourcesFile() {
  if (process.env.ARGUS_SOURCES) return path.resolve(process.env.ARGUS_SOURCES);
  const own = path.join(ROOT, 'argus.sources.json');
  return fs.existsSync(own) ? own : path.join(ROOT, 'argus.sources.example.json');
}

async function loadAdapters() {
  const file = sourcesFile();
  let spec;
  try { spec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    console.warn(`[argus] couldn't read ${file}: ${e.message}`);
    return [];
  }
  const base = path.dirname(file);
  const resolveFrom = (p) => (p ? path.resolve(base, p.replace(/^~(?=\/)/, process.env.HOME || '~')) : null);
  const out = [];
  for (const src of spec.sources || []) {
    if (src.enabled === false) continue;
    const name = String(src.adapter || '');
    let impl = BUILTIN.find((b) => b.app === name);
    if (!impl && name === 'sql') impl = sqlAdapter(src);
    if (!impl && name === 'markdown') impl = markdownAdapter(src);
    if (!impl && /\.m?js$/.test(name)) impl = (await import(pathToFileURL(resolveFrom(name)).href)).default;
    if (!impl) { console.warn(`[argus] unknown adapter "${name}" for source "${src.id}"`); continue; }
    out.push({
      app: String(src.id || impl.app || name),
      label: src.label || impl.label || src.id || name,
      file: resolveFrom(src.file),
      dir: resolveFrom(src.dir),
      read: impl.read,
      readFolder: impl.readFolder,
    });
  }
  return out;
}

/** A built-in adapter by name (used by the tests). */
export const builtin = (name) => BUILTIN.find((b) => b.app === name);
/** Factories for the generic adapters (used by the tests). */
export const generic = { sql: sqlAdapter, markdown: markdownAdapter };

/** The adapter names built in, for documentation and the example config. */
export const BUILTIN_ADAPTERS = BUILTIN.map((b) => ({ adapter: b.app, label: b.label }));

export const ADAPTERS = await loadAdapters();
export const APP_LABEL = Object.fromEntries(ADAPTERS.map((a) => [a.app, a.label]));
