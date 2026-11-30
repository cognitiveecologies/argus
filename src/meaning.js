// Search by meaning, locally. Every passage gets a small vector from a local embedding model
// (bge-small-en-v1.5, via Transformers.js). A search then finds passages that mean something
// close to the topic even when they share none of its words. No model call, no network after
// the first download.
//
// Argus has no dependencies of its own. It uses @huggingface/transformers from this folder if you
// have installed it (`npm install @huggingface/transformers`), or borrows it read-only from a
// sibling app cloned next to this one (Pocket, Resurface, Mind Garden, Worldbuilder). If neither
// is found, meaning search is simply off and keyword search carries on.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT, DATA } from './db.js';

const MODEL = 'Xenova/bge-small-en-v1.5';
const DIMS = 384;
const QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';
const SIBLINGS = path.resolve(ROOT, '..');
const HOSTS = [ROOT, ...['pocket', 'resurface', 'mindgarden', 'worldbuilder'].map((n) => path.join(SIBLINGS, n))];

let extractor = null; // promise
let offReason = null;

function locate() {
  let lib = null, models = null;
  for (const h of HOSTS) {
    if (!lib && fs.existsSync(path.join(h, 'node_modules', '@huggingface', 'transformers', 'package.json'))) lib = h;
    const m = h === ROOT ? path.join(DATA, 'models') : path.join(h, 'data', 'models');
    if (!models && fs.existsSync(path.join(m, MODEL, 'onnx', 'model.onnx'))) models = m;
  }
  return { lib, models };
}

function getExtractor() {
  if (extractor) return extractor;
  extractor = (async () => {
    const { lib, models } = locate();
    if (!lib) throw new Error('meaning search is off: install @huggingface/transformers here, or clone a sibling app that has it');
    const tf = createRequire(path.join(lib, 'package.json'))('@huggingface/transformers');
    // Use a model a sibling already downloaded if there is one; otherwise download it once into data/models.
    tf.env.cacheDir = models || path.join(DATA, 'models');
    tf.env.allowRemoteModels = !models;
    return tf.pipeline('feature-extraction', MODEL);
  })();
  extractor.catch((e) => { offReason = e.message; });
  return extractor;
}

async function encode(texts) {
  const ex = await getExtractor();
  const out = await ex(texts, { pooling: 'cls', normalize: true });
  return out.tolist().map((row) => Float32Array.from(row));
}

const blob = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const unblob = (b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

export function ensureTable(db) {
  db.exec('CREATE TABLE IF NOT EXISTS vectors (item_id INTEGER PRIMARY KEY, hash TEXT NOT NULL, vec BLOB NOT NULL)');
}

let version = 0;
let cache = null; // { version, ids: Int32Array, voices: [], mat: Float32Array }
let working = false;
const progress = { done: 0, total: 0 };

export function meaningStatus(db) {
  ensureTable(db);
  const total = db.prepare('SELECT COUNT(*) AS n FROM items').get().n;
  const done = db.prepare('SELECT COUNT(*) AS n FROM vectors v JOIN items i ON i.id = v.item_id AND i.hash = v.hash').get().n;
  return { on: !offReason, reason: offReason, done, total, working };
}

/** Embed every passage that has no vector yet (or whose text changed). Her own words go first. Runs in the background. */
export async function embedPending(db) {
  if (working) return;
  working = true;
  ensureTable(db);
  try {
    db.exec('DELETE FROM vectors WHERE item_id NOT IN (SELECT id FROM items)');
    const todo = db.prepare(`SELECT i.id, i.hash, i.title, i.text FROM items i LEFT JOIN vectors v ON v.item_id = i.id
                             WHERE v.item_id IS NULL OR v.hash != i.hash
                             ORDER BY CASE i.voice WHEN 'mine' THEN 0 WHEN 'condensed' THEN 1 ELSE 2 END, i.id`).all();
    progress.total = todo.length; progress.done = 0;
    if (!todo.length) return;
    const put = db.prepare('INSERT INTO vectors (item_id, hash, vec) VALUES (?, ?, ?) ON CONFLICT (item_id) DO UPDATE SET hash = excluded.hash, vec = excluded.vec');
    const B = 16;
    for (let i = 0; i < todo.length; i += B) {
      const batch = todo.slice(i, i + B);
      // The model reads about the first 350 words of a passage; the title helps place short ones.
      const vecs = await encode(batch.map((r) => `${r.title ? `${r.title}. ` : ''}${r.text}`.slice(0, 2200)));
      db.exec('BEGIN');
      batch.forEach((r, k) => put.run(r.id, r.hash, blob(vecs[k])));
      db.exec('COMMIT');
      progress.done = Math.min(todo.length, i + B);
      version++;
      await new Promise((r) => setImmediate(r));
    }
  } catch (e) {
    offReason = offReason || e.message;
  } finally {
    working = false;
  }
}

function matrix(db) {
  if (cache && cache.version === version) return cache;
  const rows = db.prepare('SELECT v.item_id AS id, v.vec, i.voice FROM vectors v JOIN items i ON i.id = v.item_id AND i.hash = v.hash').all();
  const mat = new Float32Array(rows.length * DIMS);
  const ids = new Int32Array(rows.length);
  const voices = new Array(rows.length);
  rows.forEach((r, k) => { ids[k] = r.id; voices[k] = r.voice; mat.set(unblob(r.vec), k * DIMS); });
  cache = { version, ids, voices, mat };
  return cache;
}

/**
 * How close every passage is to the topic. `probes` are sentences written the way the person might
 * have said it; a passage's closeness is its best match against the topic or any probe.
 * Returns Map(itemId -> { sim, probe }) or null when meaning search is unavailable.
 */
export async function closeness(db, topic, probes = [], voices = ['mine', 'condensed']) {
  ensureTable(db);
  let q;
  try {
    const texts = [QUERY_PREFIX + topic, ...probes.slice(0, 8)];
    q = await encode(texts);
  } catch { return null; }
  const labels = [topic, ...probes.slice(0, 8)];
  const { ids, voices: vs, mat } = matrix(db);
  const out = new Map();
  for (let k = 0; k < ids.length; k++) {
    if (!voices.includes(vs[k])) continue;
    let best = -1, which = 0;
    const off = k * DIMS;
    for (let j = 0; j < q.length; j++) {
      const v = q[j];
      let dot = 0;
      for (let d = 0; d < DIMS; d++) dot += v[d] * mat[off + d];
      if (dot > best) { best = dot; which = j; }
    }
    out.set(ids[k], { sim: best, probe: labels[which] });
  }
  return out;
}
