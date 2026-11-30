// Claude call 1 of 2: turn a topic into key terms and pick whole collections to pull in.
// Claude sees the topic, the names of their collections, and a handful of short snippets from a
// quick local search (so it can pick up their own vocabulary). It never sees the full archive.
import { ask, parseJson } from './claude.js';
import { containerMap, naivePlan, normalizePlan, runPlan } from './search.js';
import { config } from './db.js';

const SYSTEM = `You plan searches over one person's private archive of their own thinking: notes, drafts, transcripts, saved highlights and summaries condensed from their notes. The search engine is a plain keyword index (stemmed, case-insensitive, phrase matching). It finds only the words you give it, so your job is to think of every way this person might have talked about the topic, including when they never used the topic's name.

Reply with one JSON object and nothing else:
{"angle": "...", "core": [...], "related": [...], "broad": [...], "probes": [...], "containers": [...]}

- angle: one sentence on how you read the topic and what you are casting the net for.
- core (10-20): words and short phrases that almost always mean this topic when they appear. Include the technical names, the everyday ways of saying it, close synonyms, key thinkers and named theories, and their own coined or recurring terms that you can see in the snippets or collection names.
- related (10-25): neighbouring concepts, sub-questions, examples, applications and opposing ideas that someone circling this topic would mention.
- broad (5-12): single common words that hint at the topic but are weak alone. A passage needs two of these, or one plus a stronger term, to count.
- probes (5-7): full sentences, each 12-30 words, written in the first person the way they might actually have said it out loud in a voice note, each taking a different angle on the topic (a claim, a worry, a personal example, a question, how it shows up in their work). These are matched by meaning, not by words, so make them natural and concrete, and borrow their phrasing from the snippets where you can.
- containers: the numeric ids of collections from the list that are substantially about this topic and should be pulled in whole. Be selective: a collection that only touches the topic belongs in no list. Small focused collections (a web, a section) are good picks; never pick a huge general one.

Rules for terms: 1 to 4 words each. Write them as they would literally appear in informal speech and notes, not as titles. Stemming is automatic, so give one form only ("perceive" also finds "perceiving"). Spelling variants and hyphen/no-hyphen forms that differ in letters are worth listing ("sapir whorf", "whorfian"). Do not pad with generic academic words ("framework", "analysis", "concept").`;

export async function makePlan(db, topic, { reading = false, key = null } = {}) {
  const cfg = config();
  const conts = containerMap(db).filter((c) => c.n <= 400);
  const byApp = new Map();
  for (const c of conts) {
    if (!byApp.has(c.appLabel)) byApp.set(c.appLabel, []);
    byApp.get(c.appLabel).push(`  ${c.id} | ${c.kind}: ${c.name} (${c.n})${c.description ? ` — ${c.description.replace(/\s+/g, ' ').slice(0, 90)}` : ''}`);
  }
  const map = [...byApp.entries()].map(([app, lines]) => `${app}\n${lines.join('\n')}`).join('\n');

  const first = runPlan(db, naivePlan(topic), { reading: false, limitOwn: 16 }).results;
  const snippets = first.map((r) => `- (${r.appLabel}, ${r.kind}) ${snippet(r.short || r.text, 260)}`).join('\n');

  const prompt = `TOPIC: ${topic}

HER COLLECTIONS (id | kind: name (number of passages) — description)
${map}

SNIPPETS from a quick first search of their own words, to show their vocabulary (may be only loosely relevant):
${snippets || '(the quick search found nothing; rely on the topic and the collection names)'}

Return the JSON plan.`;

  const { text, usage } = await ask({ system: SYSTEM, prompt, model: cfg.termsModel, effort: cfg.termsEffort, key, timeoutMs: 4 * 60 * 1000 });
  const raw = parseJson(text);
  const valid = new Set(conts.map((c) => c.id));
  const plan = normalizePlan({ ...raw, containers: (raw.containers || []).map(Number).filter((id) => valid.has(id)) });
  if (!plan.core.length && !plan.related.length) throw new Error('Claude returned no key terms.');
  return { plan, usage, reading };
}

function snippet(text, n) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}
