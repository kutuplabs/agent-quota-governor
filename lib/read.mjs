// Quota readers. They only ask the official CLIs for what they already report about your own
// account. No credential, token or session file is read, and no model is called.
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import { parseClaudeUsage, parseCodexRateLimits } from './parse.mjs';

/** Claude Code: the `/usage` slash command in print mode. Slow (tens of seconds) but free. */
export function readClaude(timeoutMs = 90_000) {
  const r = spawnSync('claude -p --max-turns 1', { input: '/usage', cwd: os.tmpdir(), shell: true, windowsHide: true, encoding: 'utf8', timeout: timeoutMs });
  return r.error ? null : parseClaudeUsage(String(r.stdout || ''));
}

/** Codex: `account/rateLimits/read` over the app-server's JSON-RPC on stdio. About a second. */
export function readCodex(timeoutMs = 20_000) {
  return new Promise((resolve) => {
    let buf = '', done = false;
    const p = spawn('codex app-server', { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const send = (o) => { try { p.stdin.write(`${JSON.stringify(o)}\n`); } catch { /* closed */ } };
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { p.stdin.end(); p.kill(); } catch { /* gone */ }
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    p.on('error', () => finish(null));
    p.stdin.on('error', () => finish(null)); // codex is not installed: the shell is gone before the request is written
    p.on('exit', () => finish(null));
    p.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        let m;
        try { m = JSON.parse(buf.slice(0, i)); } catch { m = null; }
        buf = buf.slice(i + 1);
        if (m?.id === 1) { send({ method: 'initialized' }); send({ id: 2, method: 'account/rateLimits/read' }); }
        if (m?.id === 2) finish(m.error ? null : parseCodexRateLimits(m.result));
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-quota-governor', version: '0.1.2' } } });
  });
}

export const READERS = { claude: readClaude, codex: readCodex };
