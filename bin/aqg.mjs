#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, burnPoints, decide, fillCommand, nextResume, pick } from '../lib/decide.mjs';
import { isMissing } from '../lib/installed.mjs';
import { READERS } from '../lib/read.mjs';

const HOME = process.env.AQG_HOME || path.join(os.homedir(), '.agent-quota-governor');
const STATE = path.join(HOME, 'state.json');
const RUNNING = path.join(HOME, 'running'); // one file per run in progress
const BUILTIN = { providers: { claude: { command: ['claude', '-p', '--model', '{model}'] }, codex: { command: ['codex', 'exec', '-m', '{model}', '-'] } } };
const DEFERRED = 75; // EX_TEMPFAIL: "try again later"

const argv = process.argv.slice(2);
const dash = argv.indexOf('--');
const own = dash < 0 ? argv : argv.slice(0, dash);
const rest = dash < 0 ? [] : argv.slice(dash + 1);
const flag = (name) => own.includes(`--${name}`);
const opt = (name) => { const i = own.indexOf(`--${name}`); return i < 0 ? null : own[i + 1]; };

function loadConfig() {
  const file = opt('config') || ['governor.json', path.join(HOME, 'config.json')].find(existsSync);
  if (!file) return BUILTIN;
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  cfg.providers ||= { ...BUILTIN.providers };
  for (const [id, p] of Object.entries(cfg.providers)) cfg.providers[id] = { ...BUILTIN.providers[id], ...p };
  return cfg;
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Windows refuses to touch a file for a moment while another process reads or replaces it. */
function patiently(fn) {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) { if (i >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; }
    sleep(25);
  }
}
function readState() {
  try { return JSON.parse(patiently(() => readFileSync(STATE, 'utf8'))) || {}; } catch (e) {
    if (e.code === 'ENOENT' || e instanceof SyntaxError) return {};
    throw e; // unreadable is not empty: writing now would erase the history
  }
}
/**
 * Apply `change` to the state as it is on disk now, and return the result. Jobs overlap and can last for hours,
 * so a copy read at the start must never be written back: it would erase the runs and holds of the others.
 */
function updateState(change) {
  mkdirSync(HOME, { recursive: true });
  const lock = `${STATE}.lock`;
  let held = false;
  for (const until = Date.now() + 5000; !held && Date.now() < until;) {
    try { mkdirSync(lock); held = true; } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      // The lock is held for milliseconds; an old one was left by a process that was killed.
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) rmdirSync(lock); } catch { /* released meanwhile */ }
      sleep(20);
    }
  }
  try {
    const state = readState();
    change(state);
    const tmp = `${STATE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    patiently(() => renameSync(tmp, STATE));
    return state;
  } finally {
    if (held) try { rmdirSync(lock); } catch { /* already gone */ }
  }
}

/** Refresh readings older than `maxAgeMin`. A failed read keeps the previous reading (it ages out on its own). */
async function refresh(config, ids, maxAgeMin) {
  const known = readState().readings || {};
  const fresh = {};
  await Promise.all(ids.map(async (id) => {
    const old = known[id];
    if (old && Date.now() - Date.parse(old.at) < maxAgeMin * 6e4) return;
    const r = READERS[config.providers[id].reader || id] && await READERS[config.providers[id].reader || id]();
    if (r) fresh[id] = { ...r, at: new Date().toISOString() };
  }));
  return updateState((state) => {
    state.readings ||= {};
    for (const [id, r] of Object.entries(fresh)) if (!(Date.parse(state.readings[id]?.at) > Date.parse(r.at))) state.readings[id] = r;
  });
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
/** Note a run in progress. The file's time is refreshed while it runs, so it tells later when a killed run ended. */
function markRunning(run) {
  mkdirSync(RUNNING, { recursive: true });
  const file = path.join(RUNNING, `${process.pid}-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify({ ...run, pid: process.pid }));
  const touch = () => { try { utimesSync(file, new Date(), new Date()); } catch { /* the next beat tries again */ } };
  setInterval(touch, 30_000).unref();
  return file;
}
/** Runs whose aqg is gone: stopped by a time limit, Ctrl+C, a closed terminal or a reboot. */
function cutRuns() {
  let names = [];
  try { names = readdirSync(RUNNING); } catch { /* nothing ran yet */ }
  return names.flatMap((name) => {
    const file = path.join(RUNNING, name);
    try {
      const seen = statSync(file).mtimeMs;
      const run = JSON.parse(readFileSync(file, 'utf8'));
      // After a reboot the pid may belong to another program.
      return alive(run.pid) && seen > Date.now() - os.uptime() * 1000 ? [] : [{ ...run, file, seen }];
    } catch { return []; } // finished meanwhile, or being written right now
  });
}
const ruleOf = (config, id, key) => config.providers[id]?.[key] ?? config.defaults?.[key] ?? DEFAULTS[key];
const measures = (config, id) => Boolean(READERS[config.providers[id]?.reader || id]) && Boolean(config.providers[id]) && (config.defaults?.measureBurn ?? true) && config.providers[id].measureBurn !== false;
/** Put runs that were cut short in the history, and rest their provider if they burned too much. */
function settle(config, cut) {
  return updateState((state) => {
    for (const run of cut) {
      const { at, provider, model, before, file, seen } = run;
      const restsUntil = seen + ruleOf(config, provider, 'cooldownHours') * 36e5;
      let burn = null;
      // Past the rest period the difference is mostly other work, so it is not charged to this run.
      if (measures(config, provider) && restsUntil > Date.now()) {
        const after = state.readings?.[provider];
        if (!(Date.parse(after?.at) > seen)) continue; // the quota could not be read; the next command tries again
        burn = burnPoints(before, after);
      }
      try { unlinkSync(file); } catch { continue; } // another aqg was first
      state.runs = [{ at, provider, model, exit: null, burn }, ...(state.runs || [])].slice(0, 200);
      if (burn === null || burn < ruleOf(config, provider, 'burnAlertPoints')) continue;
      state.holds = { ...state.holds, [provider]: Math.max(restsUntil, state.holds?.[provider] || 0) };
      console.error(`[aqg] abnormal burn: a run that was cut short used ${burn} weekly points. ${provider} rests until ${when(restsUntil)}.`);
    }
  });
}
const decideAll = (config, state, now = Date.now()) => Object.fromEntries(Object.entries(config.providers).map(
  ([id, p]) => [id, decide({ ...config.defaults, ...p }, state.readings?.[id], now, state.holds?.[id])],
));
const when = (t) => (Number.isFinite(t) ? new Date(t).toLocaleString() : 'unknown');
const pctOf = (v) => (Number.isFinite(v) ? `${v}%` : '?');

const USAGE = 'usage: aqg status | pick | run [--provider id] -- <prompt>\n  options: --config <file>  --json  --fresh  --help  --version';
/** First argument that would otherwise be ignored in silence, as a message; null when all are known. */
function badArgument(cmd) {
  if (!['status', 'pick', 'run'].includes(cmd)) return `unknown command: ${cmd}`;
  for (let i = 1; i < own.length; i++) {
    if (['--config', '--provider'].includes(own[i])) { if (!own[++i]) return `${own[i - 1]} needs a value`; }
    else if (!['--json', '--fresh'].includes(own[i])) return own[i].startsWith('-') || cmd !== 'run' ? `unknown option: ${own[i]}` : 'put the prompt after --, e.g. aqg run -- "fix the failing test"';
  }
  return cmd === 'run' && !rest.length && process.stdin.isTTY ? 'no prompt: pass it after -- or on stdin' : null;
}

async function main() {
  const cmd = own[0];
  // Checked before anything runs: `aqg run --help` must never start an agent.
  if (!cmd || cmd === 'help' || flag('help') || own.includes('-h')) { console.log(USAGE); return 0; }
  if (flag('version') || own.includes('-v')) { console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); return 0; }
  const wrong = badArgument(cmd);
  if (wrong) { console.error(`aqg: ${wrong}\n${USAGE}`); return 2; }
  const config = loadConfig();
  const ids = Object.keys(config.providers);
  for (const p of Object.values(config.providers)) p.missing = isMissing(p);
  const active = ids.filter((id) => config.providers[id].enabled !== false);
  const absent = active.filter((id) => config.providers[id].missing);
  if (cmd !== 'status' && active.length && absent.length === active.length) {
    console.error(`aqg: ${absent.map((id) => config.providers[id].command[0]).join(' and ')} not found on PATH. Install the CLI and sign in first.`);
    return 127;
  }
  const wanted = opt('provider');
  if (wanted && !config.providers[wanted]) { console.error(`aqg: unknown provider: ${wanted} (known: ${ids.join(', ')})`); return 2; }
  if (wanted && cmd !== 'status' && config.providers[wanted].enabled !== false && config.providers[wanted].missing) {
    console.error(`aqg: ${config.providers[wanted].command[0]} not found on PATH. Install the CLI and sign in first.`);
    return 127;
  }
  const installed = ids.filter((id) => !config.providers[id].missing);
  const cut = cutRuns();
  const recheck = installed.filter((id) => measures(config, id) && cut.some((run) => run.provider === id));
  let state = await refresh(config, installed.filter((id) => !recheck.includes(id)), flag('fresh') ? 0 : 10);
  if (cut.length) {
    await refresh(config, recheck, 0);
    state = settle(config, cut);
  }
  const decisions = decideAll(config, state);
  const chosen = wanted || pick(decisions);

  if (cmd === 'status') {
    if (flag('json')) { console.log(JSON.stringify({ decisions, readings: state.readings, pick: pick(decisions) }, null, 2)); return 0; }
    for (const id of ids) {
      const r = state.readings?.[id], d = decisions[id];
      const act = config.providers[id].missing ? 'SKIP ' : d.action === 'defer' ? `DEFER until ${when(d.resumeAt)}` : `RUN${d.model ? ` (${d.model})` : ''}`;
      console.log(`${id.padEnd(10)} session ${pctOf(r?.sessionPercent).padEnd(5)} week ${pctOf(r?.weeklyPercent).padEnd(5)} ${act}  - ${d.reason}`);
    }
    console.log(`pick: ${pick(decisions) || 'none'}`);
    return 0;
  }

  const d = decisions[chosen];
  if (!d || d.action !== 'run') {
    const msg = { deferred: true, resumeAt: wanted ? d.resumeAt : nextResume(decisions), decisions };
    const why = wanted ? `${wanted}: ${d.reason}` : 'no provider has quota to spare';
    console.error(flag('json') ? JSON.stringify(msg) : `deferred: ${why}. Next opening: ${when(msg.resumeAt)}`);
    return DEFERRED;
  }
  if (cmd === 'pick') {
    console.log(flag('json') ? JSON.stringify({ provider: chosen, ...d }) : `${chosen}${d.model ? ` ${d.model}` : ''}`);
    return 0;
  }

  // run: the prompt goes to the CLI on stdin, so it never passes through a shell.
  const prompt = rest.length ? rest.join(' ') : readFileSync(0, 'utf8');
  const p = config.providers[chosen];
  const command = fillCommand(p.command, d.model);
  console.error(`[aqg] ${chosen}${d.model ? ` (${d.model})` : ''}: ${d.reason}`);
  const before = state.readings?.[chosen];
  const running = markRunning({ at: new Date().toISOString(), provider: chosen, model: d.model, before });
  const code = await new Promise((resolve) => {
    const child = spawn(command.join(' '), { shell: true, windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', () => resolve(127));
    child.on('exit', (c) => resolve(c ?? 1));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
  const entry = { at: new Date().toISOString(), provider: chosen, model: d.model, exit: code, burn: null };
  let hold = null;
  if (measures(config, chosen)) {
    const after = await refresh(config, [chosen], 0);
    entry.burn = burnPoints(before, after.readings?.[chosen]);
    if (entry.burn !== null && entry.burn >= ruleOf(config, chosen, 'burnAlertPoints')) {
      const hours = ruleOf(config, chosen, 'cooldownHours');
      hold = Date.now() + hours * 36e5;
      console.error(`[aqg] abnormal burn: this run used ${entry.burn} weekly points. ${chosen} rests for ${hours} h.`);
    }
  }
  updateState((latest) => {
    if (hold) latest.holds = { ...latest.holds, [chosen]: hold };
    latest.runs = [entry, ...(latest.runs || [])].slice(0, 200);
    try { unlinkSync(running); } catch { /* already gone */ }
  });
  return code;
}

process.exitCode = await main();
