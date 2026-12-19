import assert from 'node:assert/strict';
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
