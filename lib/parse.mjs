// Pure parsers for the quota text/JSON the official CLIs report. No IO.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// "resets Jul 9, 6:59pm" / "resets Sep 17, 7pm" / "resets Jan 7, 2027, 7pm" -> unix seconds. The CLI writes
// the year only when the reset falls in another year; without one the nearest future date wins.
function resetStamp(m, nowMs) {
  if (!m) return null;
  const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
  if (month < 0) return null;
  const hour = (Number(m[4]) % 12) + (/pm/i.test(m[6]) ? 12 : 0);
  const at = (y) => new Date(y, month, Number(m[2]), hour, Number(m[5] || 0)).getTime();
  if (m[3]) return Math.floor(at(Number(m[3])) / 1000);
  const year = new Date(nowMs).getFullYear();
  for (const y of [year, year + 1]) {
    const t = at(y);
    if (t >= nowMs) return Math.floor(t / 1000);
  }
  return null;
}

const RESET = String.raw`[^\n]*?resets\s+([A-Za-z]{3,})\s+(\d{1,2}),\s*(?:(\d{4}),\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)`;

/** Reply of Claude Code's `/usage` command. Returns null when the text is not a usage panel. */
export function parseClaudeUsage(text, nowMs = Date.now()) {
  const pct = (label) => { const m = new RegExp(`${label}:\\s*(\\d+(?:\\.\\d+)?)%\\s*used`, 'i').exec(text); return m ? Number(m[1]) : null; };
  const reset = (label) => resetStamp(new RegExp(`${label}:${RESET}`, 'i').exec(text), nowMs);
  const S = 'Current session', W = String.raw`Current week \(all models\)`;
  const sessionPercent = pct(S), weeklyPercent = pct(W);
  if (sessionPercent === null && weeklyPercent === null) return null;
  return { sessionPercent, weeklyPercent, sessionResetsAt: reset(S), weeklyResetsAt: reset(W) };
}

/** Result of Codex app-server `account/rateLimits/read`. Windows are told apart by length, not by key. */
export function parseCodexRateLimits(result) {
  const rl = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  const out = { sessionPercent: null, weeklyPercent: null, sessionResetsAt: null, weeklyResetsAt: null };
  for (const w of [rl?.primary, rl?.secondary]) {
    if (!Number.isFinite(w?.usedPercent)) continue;
    const weekly = Number.isFinite(w.windowDurationMins) ? w.windowDurationMins >= 7000 : w === rl.secondary;
    out[weekly ? 'weeklyPercent' : 'sessionPercent'] = w.usedPercent;
    out[weekly ? 'weeklyResetsAt' : 'sessionResetsAt'] = Number.isFinite(w.resetsAt) ? w.resetsAt : null;
  }
  return out.sessionPercent === null && out.weeklyPercent === null ? null : out;
}
