// Pure decision logic. Every function takes its data as arguments, so it can be tested and reused.
const WEEK = 7 * 864e5;

export const DEFAULTS = {
  weeklyLimit: 80,      // stop using the provider at this weekly % (leave the rest for interactive use)
  sessionLimit: 90,     // same for the short (5 hour) window
  downgradeAt: 0.75,    // switch to fallbackModel at weeklyLimit * downgradeAt
  paceSlack: 10,        // points the weekly usage may run ahead of an even burn before runs are deferred
  staleMinutes: 120,    // a reading older than this counts as unknown
  burnAlertPoints: 8,   // one run burning this many weekly points is abnormal
  cooldownHours: 5,     // how long a provider rests after an abnormal burn
  onUnknown: 'run',     // 'run' or 'defer' when the quota cannot be read
};

const ms = (unixSeconds) => (Number.isFinite(unixSeconds) ? unixSeconds * 1000 : null);

/**
 * What to do with one provider right now.
 * @returns {{action:'run'|'defer', model:string|null, downgraded:boolean, headroom:number|null, reason:string, resumeAt:number|null}}
 */
export function decide(cfg, reading, now = Date.now(), holdUntil = null) {
  const c = { ...DEFAULTS, ...cfg };
  const base = { model: c.model ?? null, downgraded: false, headroom: null, resumeAt: null };
  const defer = (reason, resumeAt = null) => ({ ...base, action: 'defer', reason, resumeAt });
  if (c.enabled === false) return defer('disabled');
  if (c.missing) return defer('not installed');
  if (holdUntil && holdUntil > now) return defer('cooling down after an abnormal burn', holdUntil);
  if (!reading || !(now - Date.parse(reading.at) <= c.staleMinutes * 6e4)) {
    return c.onUnknown === 'defer' ? defer('quota unknown') : { ...base, action: 'run', reason: 'quota unknown, running anyway' };
  }
  const s = reading.sessionPercent, w = reading.weeklyPercent;
  const weeklyReset = ms(reading.weeklyResetsAt);
  if (Number.isFinite(w)) base.headroom = c.weeklyLimit - w;
  if (Number.isFinite(s) && s >= c.sessionLimit) return defer(`session window at ${s}% (limit ${c.sessionLimit}%)`, ms(reading.sessionResetsAt));
  if (Number.isFinite(w) && w >= c.weeklyLimit) return defer(`week at ${w}% (limit ${c.weeklyLimit}%)`, weeklyReset);
  if (Number.isFinite(w) && weeklyReset > now) {
    const start = weeklyReset - WEEK;
    const target = c.weeklyLimit * Math.min(1, (now - start) / WEEK);
    if (w > target + c.paceSlack) {
      return defer(`week at ${w}%, even pace is ${Math.round(target)}%`, Math.round(start + ((w - c.paceSlack) / c.weeklyLimit) * WEEK));
    }
  }
  if (c.fallbackModel && Number.isFinite(w) && w >= c.weeklyLimit * c.downgradeAt) {
    return { ...base, action: 'run', model: c.fallbackModel, downgraded: true, reason: `week at ${w}%, using the fallback model` };
  }
  return { ...base, action: 'run', reason: Number.isFinite(w) ? `week at ${w}%` : 'ok' };
}

/** Best provider to run on: full model before fallback model, then most weekly headroom, then config order. */
export function pick(decisions) {
  const runnable = Object.entries(decisions).filter(([, d]) => d.action === 'run');
  runnable.sort(([, a], [, b]) => (a.downgraded - b.downgraded) || ((b.headroom ?? -1) - (a.headroom ?? -1)));
  return runnable.length ? runnable[0][0] : null;
}

/** Earliest moment any deferred provider becomes usable again, or null when unknown. */
export function nextResume(decisions) {
  const times = Object.values(decisions).map((d) => d.resumeAt).filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

/** Weekly points one run burned. Null when either reading is missing or the window reset in between. */
export function burnPoints(before, after) {
  const d = after?.weeklyPercent - before?.weeklyPercent;
  return Number.isFinite(d) && d >= 0 ? Math.round(d * 10) / 10 : null;
}

/** Replace {model} in a command template. With no model, the placeholder and the flag before it are dropped. */
export function fillCommand(template, model) {
  const out = [];
  for (const part of template) {
    if (part !== '{model}') out.push(part);
    else if (model) out.push(model);
    else out.pop();
  }
  return out;
}
