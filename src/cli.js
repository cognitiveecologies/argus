#!/usr/bin/env node
import { openDb } from './db.js';
import { refreshIndex } from './indexer.js';
import { runPlan, naivePlan } from './search.js';
import { startServer } from './server.js';

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name, d) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : d; };
const db = openDb();

if (cmd === 'serve') {
  startServer(db, Number(flag('port', process.env.ARGUS_PORT || 6579)));
} else if (cmd === 'index') {
  for (const r of refreshIndex(db, { force: rest.includes('--force') })) {
    console.log(`${r.label.padEnd(20)} ${r.error === 'missing' ? 'not found, skipped' : r.error ? `ERROR ${r.error}` : r.changed ? `${r.items} passages` : 'unchanged'}`);
  }
} else if (cmd === 'search') {
  // Local keyword search, no Claude: node src/cli.js search "attention" [--reading]
  refreshIndex(db);
  const topic = rest.filter((a) => !a.startsWith('--')).join(' ');
  const out = runPlan(db, naivePlan(topic), { reading: rest.includes('--reading') });
  console.log(`${out.totals.found} passages for: ${[...out.plan.core, ...out.plan.related].join(', ')}\n`);
  for (const r of out.results.slice(0, 25)) {
    console.log(`#${r.id} [${r.tier}] ${r.appLabel} · ${r.kind}${r.title ? ` · ${r.title}` : ''}\n   ${r.text.replace(/\s+/g, ' ').slice(0, 200)}\n`);
  }
} else {
  console.log('Usage: node src/cli.js serve [--port 6579] | index [--force] | search "<topic>" [--reading]');
}
