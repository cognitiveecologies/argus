// The only place Argus talks to a model. It runs Claude Code (`claude -p`) with no tools, no
// project files and a short system prompt of its own, so each call costs only what it reads and writes.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let binCache = null;
function claudeBin() {
  if (binCache) return binCache;
  const guesses = [process.env.CLAUDE_BIN, path.join(os.homedir(), '.npm-global/bin/claude'), '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude', path.join(os.homedir(), '.claude/local/claude')].filter(Boolean);
  for (const g of guesses) if (fs.existsSync(g)) return (binCache = g);
  try { return (binCache = execFileSync('/usr/bin/which', ['claude'], { encoding: 'utf8' }).trim()); } catch { /* fall through */ }
  throw new Error("Couldn't find Claude Code on this machine (looked for the `claude` command).");
}

const running = new Map();
export function cancel(key) {
  const c = running.get(key);
  if (c) { c.cancelled = true; c.kill('SIGTERM'); }
  return !!c;
}

/** Ask Claude one question. Resolves to { text, usage }. */
export function ask({ system, prompt, model = 'sonnet', effort = 'low', timeoutMs = 10 * 60 * 1000, key = null }) {
  return new Promise((resolve, reject) => {
    let bin;
    try { bin = claudeBin(); } catch (e) { return reject(e); }
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-'));
    // Low effort keeps Claude from spending tens of thousands of tokens thinking before it writes.
    const args = ['-p', '--output-format', 'json', '--model', model, '--effort', effort, '--tools', '', '--system-prompt', system,
      '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'];
    const env = { ...process.env, PATH: [path.dirname(bin), path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':') };
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    if (key) running.set(key, child);
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
    const done = () => { clearTimeout(timer); if (key) running.delete(key); fs.rm(cwd, { recursive: true, force: true }, () => {}); };
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    child.on('error', (e) => { done(); reject(new Error(`Couldn't start Claude Code: ${e.message}`)); });
    child.on('close', (code) => {
      done();
      if (child.cancelled) return reject(new Error('Stopped.'));
      if (child.timedOut) return reject(new Error('Claude took too long, so it was stopped.'));
      let j = null;
      try { j = JSON.parse(out); } catch { /* not JSON */ }
      const text = String(j?.result ?? '').trim();
      if (code !== 0 || !j || j.is_error || !text) {
        return reject(new Error(text || err.trim().split('\n').filter(Boolean).slice(-2).join(' ') || `Claude Code exited with code ${code}.`));
      }
      const u = j.usage || {};
      resolve({
        text,
        usage: {
          model, cost_usd: j.total_cost_usd ?? null, ms: j.duration_ms ?? null,
          input_tokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0),
          output_tokens: u.output_tokens || 0,
        },
      });
    });
    child.stdin.end(prompt);
  });
}

/** Pull the first JSON object out of a reply. */
export function parseJson(text) {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('Claude did not return the key terms in the expected shape.');
  return JSON.parse(text.slice(s, e + 1));
}
