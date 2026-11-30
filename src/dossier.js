// Claude call 2 of 2: read the best passages and write a short synthesis. The document is then
// assembled here: the synthesis, followed by a handful of key quotes (their words, trimmed) that
// Claude picked as the best evidence for each theme. It is deliberately short: a clear picture of
// how they handle the topic, not an archive of every mention.
import fs from 'node:fs';
import path from 'node:path';
import { ask } from './claude.js';
import { config, DOSSIERS } from './db.js';

const SYSTEM = `You write a short study brief. The reader is one person who wants a clear, specific picture of how they think about a topic, from the passages they have written, said and saved across their apps. The brief may be handed to Claude later to help them write about the topic, so it must be precise rather than long. You are given numbered passages: every matching passage in their own words, plus a limited sample of the other kinds. The sample is not exhaustive, so never conclude that they have not said or read something because it is missing.

Each passage is labelled:
- MINE: their own words (voice notes, notes, drafts, things they said in conversations).
- CONDENSED: summaries an assistant wrote earlier from their material. Reliable about what they think, but not their wording.
- READING: other people's words they saved. These are sources they draw on, not their views.

Write in Markdown with exactly these sections, in this order. The whole reply must stay between 1,300 and 2,000 words.

# <a clear title>

## Overview
Two or three paragraphs: the position they actually take on this topic, what they are using it for, where it comes from, and where it is heading. Be concrete: name their claims, their examples and their stakes. No throat-clearing.

## Themes
Four to eight themes. For each:
### <theme name, in plain words>
One tight paragraph (90 to 160 words) setting out their specific claim and reasoning, their best example or image, and how their view has moved if dates show it. Put their distinctive phrases in quotation marks exactly as written. Refer to evidence in parentheses by app and date, like (Pocket, Jun 2026); do not use passage numbers in the prose.
Then one last line in exactly this form, naming the one to three passages that best show their own voice on this theme (prefer MINE over CONDENSED; use READING only for a source they lean on):
Quotes: 12, 33

## Tensions and open questions
Three to six short bullets: where they contradict themselves, hedge, or leave a question open.

## Their vocabulary and sources
A compact list of their coined or recurring terms and of the thinkers and works they draw on, each with a few words on how they use it.

## Outline
Five to ten chapter titles, each with one line on what it would cover. Follow the grain of their own thinking.

Rules:
- Use only what the passages say. Never add outside facts, never guess at what they "probably" think, and never smooth over a gap.
- Do not summarise every passage. Choose what a reader needs to picture how they handle the topic, and drop the rest.
- Plain, direct prose. No preamble before the title and nothing after the last section.`;

const VOICE = { mine: 'MINE', condensed: 'CONDENSED', reading: 'READING' };
const KIND_NOTE = { condensed: 'condensed by Claude from their material' };

function label(r) {
  const bits = [r.appLabel, r.kind];
  if (r.title) bits.push(`“${r.title}”`);
  if (r.author) bits.push(r.author);
  if (r.place) bits.push(r.place);
  if (r.date) bits.push(r.date);
  return bits.join(' · ');
}

/**
 * What Claude reads: every passage in their own words, plus a sample of everything else (summaries
 * written by Claude, other people's quotes). The sample takes the best-ranked passages but spreads
 * them across apps and kinds, so one big source (the Mind Garden textbook, say) can't fill it.
 */
export function selectForClaude(passages, sampleSize = config().sampleSize) {
  const own = passages.filter((r) => r.voice === 'mine');
  const other = passages.filter((r) => r.voice !== 'mine');
  const buckets = new Map();
  for (const r of other) {
    const k = `${r.app}|${r.voice}`;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(r);
  }
  const sample = [];
  const lists = [...buckets.values()];
  for (let i = 0; sample.length < sampleSize && lists.some((l) => i < l.length); i++) {
    for (const l of lists) if (i < l.length && sample.length < sampleSize) sample.push(l[i]);
  }
  sample.sort((x, y) => y.score - x.score);
  return { used: [...own, ...sample], own: own.length, sampled: sample.length, otherTotal: other.length };
}

/** What Claude will read: each passage, trimmed to fit the budget. Returns { text, chars }. */
export function passagesForClaude(passages, budget) {
  const body = (r) => (r.voice === 'mine' && r.short ? r.short : r.text).replace(/\s+\n/g, '\n').trim();
  const full = passages.map(body);
  let cap = Infinity;
  const total = (c) => full.reduce((n, t) => n + Math.min(t.length, c), 0);
  if (total(cap) > budget) {
    // Find the per-passage length that fits; short passages stay whole.
    let lo = 200, hi = 6000;
    while (hi - lo > 20) { const mid = (lo + hi) >> 1; if (total(mid) > budget) hi = mid; else lo = mid; }
    cap = lo;
  }
  const lines = passages.map((r, i) => {
    const t = full[i];
    const cut = t.length > cap ? `${t.slice(0, cap).replace(/\s+\S*$/, '')} …` : t;
    return `[${i + 1}] ${VOICE[r.voice]} (${label(r)})\n${cut}`;
  });
  const text = lines.join('\n\n');
  return { text, chars: text.length, trimmed: cap !== Infinity, cap };
}

export function estimate(passages) {
  const cfg = config();
  const sel = selectForClaude(passages);
  const p = passagesForClaude(sel.used, cfg.synthesisCharBudget);
  return {
    passages: passages.length, used: sel.used.length, own: sel.own, sampled: sel.sampled, otherTotal: sel.otherTotal, trimmed: p.trimmed,
    inputTokens: Math.round((p.chars + SYSTEM.length) / 3.2),
    // The brief itself is capped by the prompt at about 2,000 words.
    outputTokens: 3000,
  };
}

/** Split Claude's reply into the brief's text and the quote numbers under each theme. */
export function parseSynthesis(md, count) {
  const themes = [];
  let current = null;
  let title = null;
  const kept = [];
  const nums = (s) => (s.match(/\d+/g) || []).map(Number).filter((n) => n >= 1 && n <= count);
  for (const line of md.split('\n')) {
    const h1 = line.match(/^#\s+(.+)/);
    if (h1 && !title) { title = h1[1].trim(); continue; }
    const h3 = line.match(/^###\s+(.+)/);
    if (h3) { current = { name: h3[1].trim(), ids: [] }; themes.push(current); }
    else if (/^##\s+/.test(line)) current = null;
    const q = line.match(/^\s*\**(?:quotes|passages)\**\s*:\**\s*(.*)$/i);
    if (q && current) {
      for (const n of nums(q[1])) current.ids.push(n);
      continue;
    }
    kept.push(line);
  }
  return { title, body: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), themes: themes.filter((t) => t.ids.length) };
}

/** Trim a passage to about n characters, ending on a sentence or word boundary. */
export function trimQuote(text, n) {
  const t = String(text).trim();
  if (t.length <= n) return { text: t, cut: false };
  let end = t.lastIndexOf('. ', n);
  if (end < n * 0.5) end = t.lastIndexOf(' ', n);
  if (end <= 0) end = n;
  return { text: `${t.slice(0, end + 1).trim()} …`, cut: true };
}

function excerpt(r, n, quoteChars) {
  const head = `**[${n}]** ${label(r)}${KIND_NOTE[r.voice] ? ` · _${KIND_NOTE[r.voice]}_` : ''}${r.alsoIn?.length ? ` · also in ${r.alsoIn.join(', ')}` : ''}${r.private ? ' · **private: not for forward-facing use**' : ''}`;
  const { text } = trimQuote(r.text, quoteChars);
  return `${head}\n\n${text.split('\n').filter((l) => l.trim()).map((l) => `> ${l}`).join('\n>\n')}`;
}

/**
 * Build the finished Markdown document. `synth` is null for the no-Claude version, which is just
 * the best few quotes. `total` is how many passages the search matched.
 */
export function assemble({ topic, plan, passages, synth, usage, total, read }) {
  const cfg = config();
  const numbered = passages.map((r, i) => ({ r, n: i + 1 }));
  const title = synth?.title || `Key quotes on: ${topic}`;
  const today = new Date().toISOString().slice(0, 10);
  const terms = [...plan.core, ...plan.related].slice(0, 40).join(', ');
  const out = [];

  // Which quotes to print: those Claude chose per theme, otherwise the top-ranked.
  const printed = [];
  const seen = new Set();
  const want = (n) => { if (!seen.has(n) && printed.length < cfg.maxQuotes) { seen.add(n); return true; } return false; };
  const groups = [];
  if (synth?.themes.length) {
    for (const t of synth.themes) {
      const ids = t.ids.filter(want);
      if (ids.length) groups.push({ name: t.name, items: ids.map((n) => numbered[n - 1]) });
      printed.push(...ids);
    }
  } else {
    const top = numbered.filter((x) => x.r.voice !== 'reading').slice(0, cfg.maxQuotes);
    if (top.length) groups.push({ name: 'Best matches in your own words', items: top });
    const read = numbered.filter((x) => x.r.voice === 'reading').slice(0, 6);
    if (read.length) groups.push({ name: 'Reading material (other people\'s words)', items: read });
  }
  const quoteCount = groups.reduce((n, g) => n + g.items.length, 0);

  out.push(`# ${title}`, '');
  out.push(`_Topic searched: ${topic}_  `);
  out.push(`_Compiled ${today} by Argus. ${total ?? passages.length} passages in this search across your apps${synth && read ? `. Claude read all ${read.own} of your own-words passages and a sample of ${read.sampled} of the other ${read.otherTotal} (summaries and other people's words) to write this brief` : ''}._  `);
  out.push(`_Key terms used: ${terms}._`, '');
  if (synth) {
    out.push(`_The brief below was written by Claude from your passages. The ${quoteCount} key quotes after it are your own material, trimmed to about ${cfg.quoteChars} characters each. Quotes marked "condensed by Claude" are earlier summaries of your material, not your wording; quotes from reading material are other people's words._`, '');
  }
  if (numbered.some((x) => x.r.private && printed.includes(x.n))) out.push('**This document contains passages marked "not for forward-facing use". Keep it private.**', '');

  if (synth) out.push('---', '', synth.body, '');

  if (quoteCount) {
    out.push('---', '', '# Key quotes', '');
    for (const g of groups) {
      out.push(`## ${g.name}`, '');
      for (const x of g.items) out.push(excerpt(x.r, x.n, cfg.quoteChars), '');
    }
  }
  if (usage) out.push('---', '', `_Brief written with ${usage.model}: ${usage.input_tokens.toLocaleString()} tokens read, ${usage.output_tokens.toLocaleString()} written._`, '');
  return { title, markdown: out.join('\n') };
}

export async function buildDossier({ topic, plan, passages, synthesize = true, key = null }) {
  const cfg = config();
  const sel = synthesize ? selectForClaude(passages) : null;
  const used = sel ? sel.used : passages;
  let synth = null;
  let usage = null;
  if (synthesize) {
    const p = passagesForClaude(used, cfg.synthesisCharBudget);
    const prompt = `TOPIC: ${topic}\n\nThere are ${used.length} passages, numbered 1 to ${used.length}.\n\n${p.text}\n\nWrite the brief now.`;
    const res = await ask({ system: SYSTEM, prompt, model: cfg.dossierModel, effort: cfg.dossierEffort, key, timeoutMs: 20 * 60 * 1000 });
    usage = res.usage;
    synth = parseSynthesis(res.text, used.length);
  }
  const { title, markdown } = assemble({ topic, plan, passages: used, synth, usage, total: passages.length, read: sel });
  fs.mkdirSync(DOSSIERS, { recursive: true });
  const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'dossier';
  const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-');
  const file = path.join(DOSSIERS, `${slug}-${stamp}.md`);
  fs.writeFileSync(file, markdown);
  return { title, markdown, file, usage };
}
