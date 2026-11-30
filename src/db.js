// Argus's own database: a search index built from the configured sources. Nothing here is the
// original of anything; it can be deleted and rebuilt at any time.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = process.env.ARGUS_DATA_DIR || path.join(ROOT, 'data');
export const DOSSIERS = path.join(ROOT, 'dossiers');

const DEFAULTS = {
  termsModel: 'sonnet',
  dossierModel: 'sonnet',
  // How hard Claude thinks before writing: low | medium | high. Higher costs many more tokens.
  termsEffort: 'low',
  dossierEffort: 'low',
  // Claude reads ALL of the person's own words that matched (and whole sources listed in wholeApps), but only a
  // sample of everything else: AI-written summaries and other people's quotes and highlights.
  // synthesisCharBudget caps the characters sent (about 4 per token); long passages are shortened to fit.
  synthesisCharBudget: 400000,
  sampleSize: 40,
  wholeApps: [],
  // The brief stays short: only a few key quotes are printed.
  maxQuotes: 24,
  quoteChars: 650,
  // Phrases marked "not for forward-facing use". Passages containing them are flagged.
  privateTerms: [],
  // Override where a source lives, by source id: { "pocket": "/path/to/pocket.db" }
  paths: {},
};

export function config() {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')); } catch { /* defaults */ }
  return { ...DEFAULTS, ...user, paths: { ...DEFAULTS.paths, ...(user.paths || {}) } };
}

export function saveConfig(patch) {
  fs.mkdirSync(DATA, { recursive: true });
  const file = path.join(DATA, 'config.json');
  let user = {};
  try { user = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new file */ }
  fs.writeFileSync(file, JSON.stringify({ ...user, ...patch }, null, 2));
  return config();
}

export function openDb(file = path.join(DATA, 'argus.db')) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY,
      app TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref TEXT NOT NULL,
      voice TEXT NOT NULL,          -- mine | condensed | reading
      title TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      short TEXT,                   -- a condensed version, when the app keeps one
      extra TEXT NOT NULL DEFAULT '', -- search-only words (tags, concepts)
      place TEXT NOT NULL DEFAULT '', -- where it sits, for display
      date TEXT,
      author TEXT,
      hash TEXT NOT NULL,
      UNIQUE (app, kind, ref)
    );
    CREATE INDEX IF NOT EXISTS items_app ON items (app);
    CREATE INDEX IF NOT EXISTS items_hash ON items (hash);
    CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5 (
      title, text, extra, tokenize = 'porter unicode61 remove_diacritics 2'
    );
    CREATE TABLE IF NOT EXISTS containers (
      id INTEGER PRIMARY KEY,
      app TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      UNIQUE (app, ref)
    );
    CREATE TABLE IF NOT EXISTS item_container (
      item_id INTEGER NOT NULL,
      container_id INTEGER NOT NULL,
      PRIMARY KEY (item_id, container_id)
    );
    CREATE INDEX IF NOT EXISTS ic_container ON item_container (container_id);
    CREATE TABLE IF NOT EXISTS links (
      app TEXT NOT NULL,
      a INTEGER NOT NULL,
      b INTEGER NOT NULL,
      kind TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      weight REAL NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS links_a ON links (a);
    CREATE INDEX IF NOT EXISTS links_b ON links (b);
    CREATE TABLE IF NOT EXISTS app_state (
      app TEXT PRIMARY KEY,
      sig TEXT,
      indexed_at TEXT,
      item_count INTEGER NOT NULL DEFAULT 0,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS searches (
      id INTEGER PRIMARY KEY,
      topic TEXT NOT NULL,
      reading INTEGER NOT NULL DEFAULT 0,
      smart INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'queued',
      step TEXT,
      plan TEXT,
      results TEXT,
      usage TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS dossiers (
      id INTEGER PRIMARY KEY,
      search_id INTEGER,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      file TEXT,
      markdown TEXT,
      passage_count INTEGER NOT NULL DEFAULT 0,
      usage TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  return db;
}
