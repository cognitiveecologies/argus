import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtin, generic } from '../src/sources.js';

const adapter = (app) => builtin(app);
const reader = (db) => {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  return [(sql, ...p) => db.prepare(sql).all(...p), (t) => tables.has(t)];
};

test('Appception: its writing is indexed as theirs, grouped by project, and the outcome is left behind', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT, application TEXT, project TEXT, title TEXT, type TEXT, written_at TEXT, outcome TEXT, body TEXT);
    INSERT INTO documents VALUES (1,'writing','Example Fellowship','River Notes','Example Fellowship','project description','2024','rejected','The river keeps its own hours.');
    INSERT INTO documents VALUES (2,'writing','Open call','','Open call','short answer','2025','accepted','No project here.');
    INSERT INTO documents VALUES (3,'cv','','River Notes','My CV','','','','Not writing.');
    INSERT INTO documents VALUES (4,'writing','Blank','River Notes','Blank','bio','','','   ');`);
  const { items, containers } = adapter('appception').read(...reader(db));
  assert.deepEqual(items.map((i) => [i.kind, i.voice, i.in[0]]), [['project description', 'mine', 'project:River Notes'], ['short answer', 'mine', 'project:(none)']]);
  assert.deepEqual(containers.map((c) => c.name), ['River Notes', '(no project)']);
  assert.ok(!JSON.stringify(items).includes('rejected') && !JSON.stringify(items).includes('accepted'));
});

test('Portfolio: only the main profile, only what was typed in, press counted as other people\'s', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, is_default INTEGER);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT, subtitle TEXT, summary TEXT);
    CREATE TABLE items (id INTEGER PRIMARY KEY, project_id INTEGER, item_type TEXT, title TEXT, body TEXT, caption TEXT, source TEXT);
    INSERT INTO users VALUES (1,1),(2,0);
    INSERT INTO projects VALUES (1,1,'Mine','', 'My summary.'),(2,2,'Theirs','','Not theirs.');
    INSERT INTO items VALUES (1,1,'work','The piece','Typed here.','','manual'),(2,1,'document','Letter','Imported.','','appception'),
      (3,1,'note','Loose','From the index.','','argus'),(4,1,'press','Review','Somebody else wrote this.','','manual'),(5,2,'work','Theirs','No.','','manual');`);
  const { items, containers } = adapter('portfolio').read(...reader(db));
  assert.deepEqual(containers.map((c) => c.name), ['Mine']);
  assert.deepEqual(items.map((i) => [i.kind, i.voice]), [['project summary', 'mine'], ['project work', 'mine'], ['project press', 'reading']]);
});

test('an app whose tables are missing indexes nothing instead of failing', () => {
  const [q, has] = reader(new DatabaseSync(':memory:'));
  for (const app of ['appception', 'portfolio']) assert.deepEqual(adapter(app).read(q, has), { items: [], containers: [], links: [] });
});

test('sql: any SQLite table becomes passages, with columns named after item fields', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE highlights (id INTEGER PRIMARY KEY, body TEXT, book TEXT, made TEXT);
    INSERT INTO highlights VALUES (1, 'Attention is the beginning of devotion.', 'Upstream', '2025-03-01'), (2, NULL, 'Empty', NULL);`);
  const a = generic.sql({ items: [{ kind: 'highlight', voice: 'reading', sql: 'SELECT id AS ref, body AS text, book AS title, made AS date FROM highlights' }] });
  const { items } = a.read(...reader(db));
  assert.deepEqual(items.map((i) => [i.kind, i.voice, i.ref, i.title, i.date]), [['highlight', 'reading', '1', 'Upstream', '2025-03-01']]);
});

test('markdown: a folder of notes, front matter respected, subfolders become collections', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-md-'));
  fs.mkdirSync(path.join(dir, 'journal'));
  fs.mkdirSync(path.join(dir, '.obsidian'));
  fs.writeFileSync(path.join(dir, 'journal', 'walk.md'), '---\ntitle: A walk\ndate: 2025-06-02\n---\nThe river was high today.');
  fs.writeFileSync(path.join(dir, 'quote.txt'), 'Someone else said this.');
  fs.writeFileSync(path.join(dir, '.obsidian', 'config.md'), 'ignored');
  const { items, containers } = generic.markdown({ voice: 'mine' }).readFolder(dir);
  assert.deepEqual(items.map((i) => [i.title, i.date, i.in]).sort(), [['A walk', '2025-06-02', ['folder:journal']], ['quote', items.find((i) => i.title === 'quote').date, []]].sort());
  assert.deepEqual(containers.map((c) => c.name), ['journal']);
});
