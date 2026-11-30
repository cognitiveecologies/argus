// The search itself. Everything here runs locally against the index: no model calls.
// A "plan" is a set of key terms in three strengths plus whole collections to pull in:
//   { core: [], related: [], broad: [], containers: [containerId] }
import { config } from './db.js';
import { APP_LABEL } from './sources.js';

const WEIGHT = { core: 3, related: 1.8, broad: 0.8 };
const STOP = new Set(`a about above after again all also am an and any are as at be because been before being below between both but by can could
did do does doing down during each few for from further had has have having he her here hers him his how i if in into is it its just like me more most
my no nor not now of off on once only or other our out over own same she should so some such than that the their them then there these they thing things
this those through to too under until up very was we were what when where which while who whom why will with would you your yours really something
think thought know going get got make made much many one two way even still back well yeah okay kind sort lot bit actually maybe want need feel
said say says see being around into every always never might been also within without across toward towards about been`.split(/\s+/));

export const words = (s) => String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
export const contentWords = (s) => words(s).filter((w) => w.length > 2 && !STOP.has(w));

/** FTS5 queries for one term: the exact phrase, and (for several words) the words near each other. */
export function termQueries(term) {
  const ws = words(term);
  if (!ws.length) return [];
  const out = [{ q: `"${ws.join(' ')}"`, factor: 1 }];
  const cw = ws.filter((w) => !STOP.has(w));
  if (ws.length > 1 && cw.length > 1) out.push({ q: `NEAR(${cw.map((w) => `"${w}"`).join(' ')}, 12)`, factor: 0.6 });
  return out;
}

function voices(reading) {
  return reading ? ['mine', 'condensed', 'reading'] : ['mine', 'condensed'];
}

function matchRows(db, q, vs) {
  const marks = vs.map(() => '?').join(',');
  try {
    return db.prepare(`SELECT items_fts.rowid AS id, -bm25(items_fts, 3.0, 1.0, 1.5) AS rel
                       FROM items_fts JOIN items i ON i.id = items_fts.rowid
                       WHERE items_fts MATCH ? AND i.voice IN (${marks}) ORDER BY rel DESC LIMIT 800`).all(q, ...vs);
  } catch { return []; }
}

export function normalizePlan(plan) {
  const seen = new Set();
  const clean = (list) => (Array.isArray(list) ? list : [])
    .map((t) => String(t).trim().replace(/\s+/g, ' ')).filter((t) => {
      const k = words(t).join(' ');
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  return {
    core: clean(plan.core), related: clean(plan.related), broad: clean(plan.broad),
    containers: [...new Set((plan.containers || []).map(Number).filter(Boolean))],
    probes: (Array.isArray(plan.probes) ? plan.probes : []).map((t) => String(t).trim()).filter(Boolean).slice(0, 8),
    angle: plan.angle || '',
  };
}

/** A plan made without Claude: the topic as a phrase, and its meaningful words. */
export function naivePlan(topic) {
  const cw = [...new Set(contentWords(topic))];
  const phrases = String(topic).split(/[,;\n]| and | or /i).map((s) => s.trim()).filter((s) => words(s).length > 1 && words(s).length <= 6);
  return normalizePlan({ core: [...phrases, ...(cw.length <= 3 ? cw : [])], related: cw.length > 3 ? cw : [], broad: [], containers: [] });
}

/**
 * Run a plan. Returns every passage that plausibly belongs, best first, each with the reasons it was found.
 * Four ways in: it matches the key terms; it is close in meaning to the topic (`sem`, from meaning.js);
 * it sits in a collection the plan pulls in whole; or it is linked (an echo, a margin, a mind-map edge)
 * to a passage that matched strongly.
 */
export function runPlan(db, plan, { reading = false, limitOwn = 600, limitReading = 250, sem = null } = {}) {
  plan = normalizePlan(plan);
  const vs = voices(reading);
  const hits = new Map(); // id -> { score, terms:Map(term->tier), reasons:[] }
  const hit = (id) => { if (!hits.has(id)) hits.set(id, { score: 0, terms: new Map(), reasons: [] }); return hits.get(id); };
  const termStats = [];

  for (const tier of ['core', 'related', 'broad']) {
    for (const term of plan[tier]) {
      const seen = new Map();
      for (const { q, factor } of termQueries(term)) {
        const rows = matchRows(db, q, vs);
        const top = rows[0]?.rel || 1;
        for (const r of rows) {
          const v = factor * (0.4 + 0.6 * (r.rel / top));
          if (!seen.has(r.id) || seen.get(r.id) < v) seen.set(r.id, v);
        }
      }
      // A term that matches a great many passages says less about each one.
      const damp = seen.size > 60 ? 1 / (1 + 1.2 * Math.log10(seen.size / 60)) : 1;
      for (const [id, v] of seen) {
        const h = hit(id);
        h.score += WEIGHT[tier] * damp * v;
        h.terms.set(term, tier);
      }
      termStats.push({ term, tier, hits: seen.size });
    }
  }

  // Closeness in meaning. Similarities from this model sit in a narrow band, so everything is
  // measured against the closest passage: within 0.13 of it counts, within 0.085 is enough on its own.
  let semTop = 0;
  if (sem && sem.size) {
    for (const v of sem.values()) if (v.sim > semTop) semTop = v.sim;
  }
  const semRel = (id) => {
    const v = sem?.get(id);
    return v ? Math.max(0, Math.min(1, (v.sim - (semTop - 0.13)) / 0.13)) : 0;
  };

  // Loose words alone are not enough: they need company, or the passage must be near in meaning.
  for (const [id, h] of hits) {
    const tiers = [...h.terms.values()];
    const strong = tiers.some((t) => t !== 'broad');
    const rel = semRel(id);
    if (!strong && (semTop ? rel < 0.15 : tiers.length < 3)) { hits.delete(id); continue; }
    h.score *= 1 + 0.12 * Math.min(tiers.length - 1, 6);
  }
  if (semTop) {
    const near = [...sem.entries()].filter(([, v]) => v.sim >= semTop - 0.085).sort((a, b) => b[1].sim - a[1].sim).slice(0, 220);
    for (const [id] of near) hit(id);
    for (const [id, h] of hits) {
      const rel = semRel(id);
      if (rel <= 0) continue;
      h.score += 4 * Math.pow(rel, 1.5);
      h.sim = sem.get(id).sim;
      if (rel >= 0.35) h.reasons.push(`close in meaning to “${snip(sem.get(id).probe, 70)}”`);
    }
  }

  // Whole collections the plan asked for (a Mind Garden section, a pocket, a board...).
  if (plan.containers.length) {
    const marks = vs.map(() => '?').join(',');
    const members = db.prepare(`SELECT ic.item_id AS id FROM item_container ic JOIN items i ON i.id = ic.item_id
                                WHERE ic.container_id = ? AND i.voice IN (${marks})`);
    const cont = db.prepare('SELECT id, app, kind, name FROM containers WHERE id = ?');
    for (const cid of plan.containers) {
      const c = cont.get(cid);
      if (!c) continue;
      for (const r of members.all(cid, ...vs)) {
        const h = hit(r.id);
        h.score += 2;
        h.reasons.push(`in the ${c.kind} “${c.name}”`);
      }
    }
  }

  // One step along the links from the strongest passages.
  const ranked = [...hits.entries()].sort((a, b) => b[1].score - a[1].score);
  const ref = ranked[Math.min(4, ranked.length - 1)]?.[1].score || 0;
  if (ref > 0) {
    const neighbours = db.prepare(`SELECT l.b AS other, l.kind, l.reason, l.weight FROM links l WHERE l.a = ?
                                   UNION ALL SELECT l.a, l.kind, l.reason, l.weight FROM links l WHERE l.b = ?`);
    const voiceOf = db.prepare('SELECT voice FROM items WHERE id = ?');
    const bonus = new Map();
    for (const [id, h] of ranked.slice(0, 80)) {
      if (h.score < ref * 0.3) break;
      for (const n of neighbours.all(id, id)) {
        if (!vs.includes(voiceOf.get(n.other)?.voice)) continue;
        const add = 0.3 * h.score * (n.weight ?? 1);
        const cur = bonus.get(n.other);
        if (!cur || cur.add < add) bonus.set(n.other, { add, from: id, kind: n.kind, reason: n.reason });
      }
    }
    for (const [id, b] of bonus) {
      const h = hit(id);
      h.score += b.add;
      h.reasons.push(`linked (${b.kind}) to #${b.from}${b.reason ? `: ${b.reason}` : ''}`);
      h.linkedFrom = b.from;
    }
  }

  // Load, flag, and fold exact duplicates held in more than one app.
  const priv = config().privateTerms.map((t) => t.toLowerCase()).filter(Boolean);
  const get = db.prepare('SELECT id, app, kind, voice, title, text, short, place, date, author, hash FROM items WHERE id = ?');
  const byHash = new Map();
  const all = [];
  for (const [id, h] of [...hits.entries()].sort((a, b) => b[1].score - a[1].score)) {
    const it = get.get(id);
    if (!it) continue;
    const dup = byHash.get(it.hash);
    if (dup) {
      const label = APP_LABEL[it.app] || it.app;
      if (it.app !== dup.app && !dup.alsoIn.includes(label)) dup.alsoIn.push(label);
      continue;
    }
    const low = it.text.toLowerCase();
    const row = {
      id, app: it.app, appLabel: APP_LABEL[it.app] || it.app, kind: it.kind, voice: it.voice, title: it.title, text: it.text,
      short: it.short || null, place: it.place, date: it.date, author: it.author, score: Math.round(h.score * 100) / 100,
      terms: [...h.terms.keys()], reasons: h.reasons, alsoIn: [], private: priv.some((p) => low.includes(p)),
    };
    byHash.set(it.hash, row);
    all.push(row);
  }

  // Strength is judged within each voice, so the person's own loose spoken thoughts are not buried under
  // textbook entries that happen to be dense with the right words.
  for (const voice of ['mine', 'condensed', 'reading']) {
    const group = all.filter((r) => r.voice === voice);
    const ref = group[Math.min(4, group.length - 1)]?.score || 1;
    for (const r of group) r.tier = r.score >= ref * 0.5 ? 'strong' : r.score >= ref * 0.22 ? 'likely' : 'maybe';
  }

  const own = all.filter((r) => r.voice !== 'reading').slice(0, limitOwn);
  const read = all.filter((r) => r.voice === 'reading').slice(0, limitReading);
  const results = [...own, ...read];
  return {
    plan, results, termStats,
    totals: { found: all.length, own: own.length, reading: read.length },
  };
}

function snip(t, n) {
  t = String(t).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/**
 * Words that keep turning up in the best passages but are rare everywhere else, and are not
 * already key terms. Offered as extra terms to try; picking one costs nothing.
 */
export function suggestTerms(db, plan, results, max = 14) {
  const top = results.filter((r) => r.voice !== 'reading').slice(0, 40);
  if (top.length < 6) return [];
  const have = new Set([...plan.core, ...plan.related, ...plan.broad].flatMap((t) => words(t)));
  const count = new Map();
  const bump = (k) => count.set(k, (count.get(k) || 0) + 1);
  for (const r of top) {
    const ws = words(r.text);
    const seen = new Set();
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i];
      if (w.length >= 5 && !STOP.has(w) && !have.has(w)) seen.add(w);
      const n = ws[i + 1];
      if (n && w.length > 2 && n.length > 2 && !STOP.has(w) && !STOP.has(n) && !(have.has(w) && have.has(n))) seen.add(`${w} ${n}`);
    }
    for (const k of seen) bump(k);
  }
  const total = db.prepare("SELECT COUNT(*) AS n FROM items WHERE voice != 'reading'").get().n || 1;
  const df = db.prepare("SELECT COUNT(*) AS n FROM items_fts JOIN items i ON i.id = items_fts.rowid WHERE items_fts MATCH ? AND i.voice != 'reading'");
  const cands = [...count.entries()].filter(([, c]) => c >= 4).sort((a, b) => b[1] - a[1]).slice(0, 90);
  const scored = [];
  for (const [k, c] of cands) {
    let n = 0;
    try { n = df.get(`"${k}"`).n; } catch { continue; }
    if (n < c || n > total * 0.08) continue;
    const lift = (c / top.length) / (n / total);
    if (lift >= 4) scored.push({ term: k, inTop: c, everywhere: n, lift });
  }
  scored.sort((a, b) => b.lift * Math.sqrt(b.inTop) - a.lift * Math.sqrt(a.inTop));
  // Drop single words already covered by a two-word suggestion above them.
  const out = [];
  for (const s of scored) {
    if (out.some((o) => o.term.includes(s.term) || s.term.includes(o.term))) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/** The map of named collections, given to Claude so it can pull in whole webs and sections. */
export function containerMap(db) {
  return db.prepare(`SELECT c.id, c.app, c.kind, c.name, c.description, COUNT(ic.item_id) AS n
                     FROM containers c LEFT JOIN item_container ic ON ic.container_id = c.id
                     GROUP BY c.id HAVING n > 0 ORDER BY c.app, c.kind, c.name`).all()
    .map((c) => ({ ...c, appLabel: APP_LABEL[c.app] || c.app }));
}
