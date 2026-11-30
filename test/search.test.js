import test from 'node:test';
import assert from 'node:assert/strict';
import { termQueries, naivePlan, normalizePlan } from '../src/search.js';
import { chunk } from '../src/sources.js';
import { parseSynthesis, passagesForClaude, trimQuote, selectForClaude } from '../src/dossier.js';

test('a phrase becomes an exact query and a nearby-words query', () => {
  const q = termQueries('well-tempered clavier');
  assert.equal(q[0].q, '"well tempered clavier"');
  assert.match(q[1].q, /^NEAR\(/);
  assert.equal(termQueries('baroque').length, 1);
});

test('plans drop duplicates across strengths', () => {
  const p = normalizePlan({ core: ['Language', 'language'], related: ['language', 'perception'], containers: ['3', 3] });
  assert.deepEqual(p.core, ['Language']);
  assert.deepEqual(p.related, ['perception']);
  assert.deepEqual(p.containers, [3]);
});

test('a topic with no Claude still yields terms', () => {
  const p = naivePlan('slow reading as a method');
  assert.ok(p.core.includes('slow reading as a method'));
});

test('chunks keep every word and their offsets', () => {
  const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} says something about a thing.`).join('\n\n');
  const cs = chunk(text, 400);
  assert.ok(cs.length > 3);
  for (const c of cs) assert.equal(text.slice(c.start, c.end).trim(), c.text);
  assert.equal(cs.map((c) => c.text).join('\n\n'), text);
});

test('the brief is split into themes and the quotes picked for each', () => {
  const md = '# Title\n\n## Themes\n### One\nText (Pocket, Jun 2026).\nQuotes: 1, 2\n### Two\nMore.\n**Quotes:** 3, 9\n\n## Textbook outline\nChapter one.';
  const s = parseSynthesis(md, 4);
  assert.equal(s.title, 'Title');
  assert.deepEqual(s.themes.map((t) => t.ids), [[1, 2], [3]]);
  assert.ok(!/Quotes:/.test(s.body));
  assert.ok(s.body.includes('Textbook outline'));
});

test('quotes are trimmed on a sentence boundary and short ones are untouched', () => {
  assert.deepEqual(trimQuote('Short one.', 100), { text: 'Short one.', cut: false });
  const long = 'First sentence is here. ' + 'word '.repeat(200);
  const t = trimQuote(long, 100);
  assert.ok(t.cut && t.text.length < 110 && t.text.startsWith('First sentence is here.'));
});

test('long passages are shortened to fit the budget, short ones are not', () => {
  const mk = (n, len) => ({ voice: 'mine', appLabel: 'A', kind: 'k', text: 'word '.repeat(len / 5), n });
  const p = passagesForClaude([mk(1, 100), mk(2, 5000), mk(3, 5000)], 3000);
  assert.ok(p.trimmed);
  assert.ok(p.chars < 3600);
  assert.ok(p.text.includes('word '.repeat(19)));
});

test('Claude reads all their own words and only a spread-out sample of the rest', () => {
  const mk = (id, app, voice, score) => ({ id, app, voice, score, text: 'x' });
  const ps = [
    ...Array.from({ length: 30 }, (_, i) => mk(i, 'notebook', 'mine', 9 - i * 0.1)),
    ...Array.from({ length: 50 }, (_, i) => mk(100 + i, 'mindgarden', 'condensed', 8 - i * 0.1)),
    ...Array.from({ length: 4 }, (_, i) => mk(200 + i, 'resurface', 'reading', 1 - i * 0.1)),
  ];
  const sel = selectForClaude(ps, 10);
  assert.equal(sel.own, 30);
  assert.equal(sel.sampled, 10);
  assert.equal(sel.otherTotal, 54);
  assert.ok(sel.used.some((r) => r.voice === 'reading'));
  assert.ok(sel.used.slice(0, 30).every((r) => r.voice === 'mine'));
});
