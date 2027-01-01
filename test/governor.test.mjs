import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { burnPoints, decide, fillCommand, nextResume, pick } from '../lib/decide.mjs';
import { parseClaudeUsage, parseCodexRateLimits } from '../lib/parse.mjs';

const NOW = Date.parse('2026-07-06T12:00:00Z');
const DAY = 864e5;
// A reading taken now, with the weekly window resetting `daysLeft` days from now.
const reading = (weeklyPercent, daysLeft = 1, sessionPercent = 10) => ({
  at: new Date(NOW).toISOString(), sessionPercent, weeklyPercent,
  weeklyResetsAt: (NOW + daysLeft * DAY) / 1000, sessionResetsAt: (NOW + 36e5) / 1000,
});

test('runs when there is room and usage is on pace', () => {
  const d = decide({ model: 'big' }, reading(40), NOW);
  assert.equal(d.action, 'run');
  assert.equal(d.model, 'big');
  assert.equal(d.headroom, 40);
});

test('defers at the weekly limit until the weekly reset', () => {
  const d = decide({}, reading(80), NOW);
  assert.equal(d.action, 'defer');
  assert.equal(d.resumeAt, NOW + DAY);
});

test('defers at the session limit until the session reset', () => {
  const d = decide({}, reading(20, 1, 95), NOW);
  assert.equal(d.action, 'defer');
  assert.equal(d.resumeAt, NOW + 36e5);
});

test('defers when the week is burning ahead of an even pace, and says when pace catches up', () => {
  // One day into the week an even burn is 80/7 = 11%. 40% is far ahead.
  const d = decide({}, reading(40, 6), NOW);
  assert.equal(d.action, 'defer');
  assert.match(d.reason, /even pace is 11%/);
  // Pace reaches (40 - 10 slack) = 30% of an 80% budget at 30/80 of the week.
  assert.equal(d.resumeAt, Math.round(NOW - DAY + (30 / 80) * 7 * DAY));
});

test('a reset in the next year is read, so the pace brake still works in the last week of December', () => {
  const now = new Date(2026, 11, 29, 12).getTime();
  const r = parseClaudeUsage([
    'Current session: 3% used · 34m of 5h · resets Jan 1, 2027, 12am (Europe/Istanbul)',
    'Current week (all models): 60% used · day 1 of 7 · resets Jan 4, 2027, 12pm (Europe/Istanbul)',
  ].join('\n'), now);
  assert.equal(r.sessionResetsAt, new Date(2027, 0, 1).getTime() / 1000);
  assert.equal(r.weeklyResetsAt, new Date(2027, 0, 4, 12).getTime() / 1000);
  const d = decide({}, { ...r, at: new Date(now).toISOString() }, now);
  assert.equal(d.action, 'defer');
  assert.match(d.reason, /even pace is 11%/);
});

test('switches to the fallback model near the limit', () => {
  const d = decide({ model: 'big', fallbackModel: 'small' }, reading(65), NOW);
  assert.deepEqual([d.action, d.model, d.downgraded], ['run', 'small', true]);
});

test('unknown or stale quota follows onUnknown', () => {
  assert.equal(decide({}, null, NOW).action, 'run');
  assert.equal(decide({ onUnknown: 'defer' }, null, NOW).action, 'defer');
  const stale = { ...reading(10), at: new Date(NOW - 3 * 36e5).toISOString() };
  assert.equal(decide({ onUnknown: 'defer' }, stale, NOW).action, 'defer');
});

test('a hold after an abnormal burn defers until it expires', () => {
  assert.equal(decide({}, reading(10), NOW, NOW + 1000).action, 'defer');
  assert.equal(decide({}, reading(10), NOW, NOW - 1000).action, 'run');
});

test('pick prefers the full model, then the most headroom', () => {
  const run = (headroom, downgraded = false) => ({ action: 'run', headroom, downgraded });
  assert.equal(pick({ a: run(10), b: run(30) }), 'b');
  assert.equal(pick({ a: run(50, true), b: run(5) }), 'b');
  assert.equal(pick({ a: { action: 'defer' }, b: run(null) }), 'b');
  assert.equal(pick({ a: { action: 'defer' } }), null);
});

test('nextResume is the earliest known opening', () => {
  assert.equal(nextResume({ a: { resumeAt: 5 }, b: { resumeAt: 3 }, c: { resumeAt: null } }), 3);
  assert.equal(nextResume({ a: { resumeAt: null } }), null);
});

test('burnPoints ignores a window reset between the two readings', () => {
  assert.equal(burnPoints({ weeklyPercent: 10 }, { weeklyPercent: 19.5 }), 9.5);
  assert.equal(burnPoints({ weeklyPercent: 90 }, { weeklyPercent: 2 }), null);
  assert.equal(burnPoints(undefined, { weeklyPercent: 2 }), null);
});

test('fillCommand drops the model flag when no model is set', () => {
  assert.deepEqual(fillCommand(['claude', '-p', '--model', '{model}'], 'opus'), ['claude', '-p', '--model', 'opus']);
  assert.deepEqual(fillCommand(['codex', 'exec', '-m', '{model}', '-'], null), ['codex', 'exec', '-']);
});

test('parses the Claude Code /usage panel, with and without minutes', () => {
  const text = 'Current session: 76% used · resets Jul 6, 3:09pm (Europe/Istanbul)\nCurrent week (all models): 15% used · resets Jul 9, 7pm (Europe/Istanbul)\nCurrent week (Opus): 25% used';
  const r = parseClaudeUsage(text, NOW);
  assert.equal(r.sessionPercent, 76);
  assert.equal(r.weeklyPercent, 15);
  assert.equal(new Date(r.weeklyResetsAt * 1000).getHours(), 19);
  assert.equal(new Date(r.sessionResetsAt * 1000).getMinutes(), 9);
  assert.equal(parseClaudeUsage('I cannot run slash commands.', NOW), null);
});

test('a reset date without a year rolls into next year instead of the past', () => {
  const dec = Date.parse('2026-12-30T12:00:00');
  const r = parseClaudeUsage('Current week (all models): 5% used · resets Jan 2, 9am', dec);
  assert.equal(new Date(r.weeklyResetsAt * 1000).getFullYear(), 2027);
});

test('parses Codex account rate limits', () => {
  const r = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 12, resetsAt: 100 }, secondary: { usedPercent: 49, resetsAt: 200 } } });
  assert.deepEqual(r, { sessionPercent: 12, weeklyPercent: 49, sessionResetsAt: 100, weeklyResetsAt: 200 });
  assert.equal(parseCodexRateLimits({}), null);
});

// The whole command, on a machine where only the given CLIs exist (stand-ins with recorded replies).
const FUTURE = Math.floor(Date.now() / 1000) + 3 * 86_400;
const STANDINS = {
  claude: 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(s==="/usage"?"Current session: 1% used\\nCurrent week (all models): 5% used":"claude got "+s))',
  codex: `require("readline").createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);if(m.id===1)console.log('{"id":1,"result":{}}');if(m.id===2)console.log('{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":95,"windowDurationMins":300,"resetsAt":${FUTURE}},"secondary":{"usedPercent":10,"windowDurationMins":10080,"resetsAt":${FUTURE}}}}}')})`,
};
function aqg(clis, args, config) {
  const root = mkdtempSync(path.join(tmpdir(), 'aqg test '));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  for (const name of clis) {
    writeFileSync(path.join(bin, `${name}.cjs`), STANDINS[name]);
    writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
    writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, name)}.cjs" "$@"\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  if (config) writeFileSync(path.join(root, 'governor.json'), JSON.stringify(config));
  const system = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32') : '/bin';
  const env = { ...process.env, AQG_HOME: path.join(root, 'home') };
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k];
  env.PATH = [bin, system].join(path.delimiter);
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/aqg.mjs', import.meta.url)), ...args], { cwd: root, env, encoding: 'utf8', input: '' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('only Claude Code installed: status works and Codex is skipped', () => {
  const r = aqg(['claude'], ['status']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /codex .*SKIP .*not installed/);
  assert.match(r.out, /pick: claude/);
});

test('only Codex installed and its session is full: the run is deferred, not sent to a missing CLI', () => {
  const r = aqg(['codex'], ['run', '--', 'hello']);
  assert.equal(r.code, 75, r.err);
});

test('no CLI installed: run says so and exits 127', () => {
  const r = aqg([], ['run', '--', 'hello']);
  assert.equal(r.code, 127);
  assert.match(r.err, /claude and codex not found on PATH/);
});

test('a config with only defaults uses both built-in providers', () => {
  const r = aqg(['claude', 'codex'], ['run', '--', 'say "hi" & it\'s'], { defaults: { onUnknown: 'defer' } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /claude got say "hi" & it's/);
});

test('CLI: help and version answer and never start an agent; a wrong argument is named', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aqg cli '));
  writeFileSync(path.join(root, 'governor.json'), JSON.stringify({ providers: { fake: { command: ['node', '-e', '"require(\'fs\').writeFileSync(\'started\', \'1\')"'] } } }));
  const run = (...a) => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/aqg.mjs', import.meta.url)), ...a], { cwd: root, env: { ...process.env, AQG_HOME: root }, encoding: 'utf8', input: 'x' });
  for (const a of [['--help'], ['-h'], ['help'], ['run', '--help']]) { const r = run(...a); assert.equal(r.status, 0); assert.match(r.stdout, /^usage: aqg/); }
  assert.match(run('--version').stdout, /^\d+\.\d+\.\d+\n$/);
  for (const [a, m] of [[['stats'], /unknown command: stats/], [['run', '--provder', 'fake', '--', 'x'], /unknown option: --provder/], [['run', 'fix it'], /after --/], [['pick', '--config'], /--config needs a value/]]) {
    const r = run(...a); assert.equal(r.status, 2); assert.match(r.stderr, m);
  }
  assert.equal(existsSync(path.join(root, 'started')), false);
  run('run', '--', '--help'); // after -- everything is prompt
  assert.equal(existsSync(path.join(root, 'started')), true);
});

test('overlapping runs keep each other\'s history and holds', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aqg overlap '));
  const state = path.join(root, 'state.json');
  const saved = () => JSON.parse(readFileSync(state, 'utf8'));
  // The job waits for the file `go`, so the test decides what happens while it runs.
  writeFileSync(path.join(root, 'job.cjs'), "const fs=require('fs');fs.writeFileSync('started-'+process.pid,'');const t=setInterval(()=>{if(fs.existsSync('go')){clearInterval(t);process.exit(0)}},20)");
  writeFileSync(path.join(root, 'governor.json'), JSON.stringify({ providers: { fake: { command: ['node', 'job.cjs'] } } }));
  // A killed process left its lock behind: it must not block anyone for long.
  mkdirSync(`${state}.lock`);
  utimesSync(`${state}.lock`, new Date(Date.now() - 6e4), new Date(Date.now() - 6e4));
  const jobs = Array.from({ length: 5 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/aqg.mjs', import.meta.url)), 'run', '--', 'x'], { cwd: root, env: { ...process.env, AQG_HOME: root }, stdio: 'ignore' });
    child.on('close', resolve);
  }));
  const started = () => readdirSync(root).filter((f) => f.startsWith('started-')).length;
  for (const until = Date.now() + 30_000; started() < 5 && Date.now() < until;) await new Promise((r) => setTimeout(r, 50));
  assert.equal(started(), 5);
  const hold = Date.now() + 36e5;
  writeFileSync(state, JSON.stringify({ ...saved(), holds: { other: hold } })); // another provider was put to rest meanwhile
  writeFileSync(path.join(root, 'go'), '');
  assert.deepEqual(await Promise.all(jobs), [0, 0, 0, 0, 0]);
  assert.equal(saved().runs.length, 5);
  assert.equal(saved().holds.other, hold);
  assert.deepEqual(readdirSync(root).filter((f) => /\.(tmp|lock)$/.test(f)), []);
});

test('a run that was killed still counts: it is in the history and its provider rests', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'aqg cut '));
  const bin = path.join(root, 'bin');
  const cli = fileURLToPath(new URL('../bin/aqg.mjs', import.meta.url));
  mkdirSync(bin);
  // The quota stands at 5% until a job has started and at 20% afterwards. The job ends when `go` exists.
  writeFileSync(path.join(bin, 'claude.cjs'), `process.stdin.resume().on("end",()=>console.log("Current session: 1% used\\nCurrent week (all models): "+(require("fs").existsSync(${JSON.stringify(path.join(root, 'started'))})?20:5)+"% used"))`);
  writeFileSync(path.join(bin, 'claude.cmd'), `@"${process.execPath}" "%~dp0claude.cjs" %*\r\n`);
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'claude.cjs')}"\n`);
  chmodSync(path.join(bin, 'claude'), 0o755);
  writeFileSync(path.join(root, 'job.cjs'), "const fs=require('fs');fs.writeFileSync('started','');setInterval(()=>{if(fs.existsSync('go'))process.exit(0)},20)");
  writeFileSync(path.join(root, 'governor.json'), JSON.stringify({ providers: { fake: { reader: 'claude', command: ['node', 'job.cjs'] } } }));
  const env = { ...process.env, AQG_HOME: root };
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k];
  env.PATH = [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter);
  const saved = () => JSON.parse(readFileSync(path.join(root, 'state.json'), 'utf8'));
  const running = () => readdirSync(path.join(root, 'running'));
  const status = () => JSON.parse(spawnSync(process.execPath, [cli, 'status', '--json'], { cwd: root, env, encoding: 'utf8' }).stdout).decisions.fake;

  t.after(() => writeFileSync(path.join(root, 'go'), '')); // a failed check must not leave the job running
  const job = spawn(process.execPath, [cli, 'run', '--', 'x'], { cwd: root, env, stdio: 'ignore' });
  for (const until = Date.now() + 30_000; !existsSync(path.join(root, 'started')) && Date.now() < until;) await new Promise((r) => setTimeout(r, 50));
  assert.equal(status().action, 'run'); // still running: nothing to settle
  assert.equal(running().length, 1);
  const closed = new Promise((r) => job.on('exit', r));
  job.kill('SIGKILL');
  await closed;
  writeFileSync(path.join(root, 'go'), '');
  const [file] = running();
  const mark = readFileSync(path.join(root, 'running', file));

  assert.match(status().reason, /cooling down/);
  assert.equal(saved().runs.length, 1);
  assert.equal(saved().runs[0].exit, null);
  assert.equal(saved().runs[0].burn, 15);
  assert.deepEqual(running(), []);

  // The same run found a day later: what was used since then is not its fault.
  writeFileSync(path.join(root, 'state.json'), '{}');
  writeFileSync(path.join(root, 'running', file), mark);
  utimesSync(path.join(root, 'running', file), new Date(Date.now() - DAY), new Date(Date.now() - DAY));
  assert.equal(status().action, 'run');
  assert.equal(saved().runs[0].burn, null);
  assert.deepEqual(running(), []);
});

test('--provider: an unknown or missing one is named instead of being deferred for ever', () => {
  const typo = aqg(['claude'], ['run', '--provider', 'cluade', '--', 'x']);
  assert.equal(typo.code, 2);
  assert.match(typo.err, /unknown provider: cluade \(known: claude, codex\)/);
  const missing = aqg(['claude'], ['run', '--provider', 'codex', '--', 'x']);
  assert.equal(missing.code, 127);
  assert.match(missing.err, /codex not found on PATH/);
  const full = aqg(['claude', 'codex'], ['run', '--provider', 'codex', '--', 'x']);
  assert.equal(full.code, 75);
  assert.match(full.err, /deferred: codex: session window at 95%/);
});
