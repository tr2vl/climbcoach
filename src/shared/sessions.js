// Play sessions, loss streaks, the honest stats and the point in a session where your play drops off. Worked out on
// your PC from your saved matches, no AI. (Port of SessionMath, SessionTilt, HonestStats and FirstDeath.)
import { deathsOf, latestCompletedRun } from './match.js';
import { BEST_MODEL } from './training.js';

const time = (date) => new Date(date).getTime();
const average = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const percent = (value) => `${Math.round(value * 100)} %`;

// ---------- Honest stats ----------

/** The one model every request of the report ran on; null when it used several, or none is recorded. */
export function soleModel(run) {
  const models = new Set(String(run?.modelID ?? '').split(',').map((m) => m.trim()).filter(Boolean));
  return models.size === 1 ? [...models][0] : null;
}

/** True when every request of the report ran on the best model. */
export const isBestModelOnly = (run) => soleModel(run) === BEST_MODEL;

/**
 * A match's raw numbers (port of HonestStats.Match); null for reference matches (someone else's play). Who died first
 * comes from the coach's death reviews (this PC's kill feed reader doesn't see the other players' teams).
 */
export function honestMatch(match) {
  if (match.isReference) return null;
  const run = latestCompletedRun(match);
  const fights = match.fights ?? [];
  const reviews = run ? deathsOf(run) : [];
  const judged = run && fights.length && reviews.length;
  const fightsKnown = judged ? fights.length : 0;
  const firsts = judged ? reviews.filter((d) => d.isFirstDeathOfFight).length : 0;
  const best = run ? isBestModelOnly(run) : false;
  const seconds = match.stats?.durationSeconds ?? match.video?.durationSeconds ?? null;
  return {
    id: match.id, playedAt: match.playedAt, heroKeys: match.heroKeys ?? [], minutes: seconds != null ? seconds / 60 : null,
    deaths: match.stats?.deaths ?? null, eliminations: match.stats?.eliminations ?? null, damage: match.stats?.damage ?? null,
    fightsWithFirstDeath: fightsKnown, firstDeaths: Math.min(firsts, fightsKnown), firstDeathSource: judged ? 'coach' : null,
    secondsBelowHalf: [], ultHolds: [],
    overall: best ? run.overallScore ?? null : null,
    scores: best ? Object.fromEntries((run.scores ?? []).filter((s) => s.score != null).map((s) => [s.category, s.score])) : {},
  };
}

export const honestMatches = (matches) => matches.map(honestMatch).filter(Boolean);

/** The stats over a group of matches. Rates are totals over totals, so a long match weighs more than a short one. */
export function honestValues(matches) {
  const sum = (list, key) => list.reduce((s, m) => s + (m[key] ?? 0), 0);
  const timed = matches.filter((m) => m.minutes != null && m.deaths != null);
  const minutes = sum(timed, 'minutes');
  const scored = matches.filter((m) => m.deaths != null && m.eliminations != null);
  const damaged = matches.filter((m) => m.deaths != null && m.damage != null);
  const fights = sum(matches, 'fightsWithFirstDeath');
  const below = matches.flatMap((m) => m.secondsBelowHalf ?? []);
  const holds = matches.flatMap((m) => m.ultHolds ?? []);
  return {
    matches: matches.length,
    deathsPer10: minutes >= 1 ? (sum(timed, 'deaths') / minutes) * 10 : null,
    eliminationsPerDeath: sum(scored, 'deaths') > 0 ? sum(scored, 'eliminations') / sum(scored, 'deaths') : null,
    damagePerDeath: sum(damaged, 'deaths') > 0 ? sum(damaged, 'damage') / sum(damaged, 'deaths') : null,
    firstDeathRate: fights > 0 ? sum(matches, 'firstDeaths') / fights : null,
    averageSecondsBelowHalf: average(below),
    averageUltHold: average(holds),
    coachJudgedFirstDeaths: matches.filter((m) => m.firstDeathSource === 'coach').length,
  };
}

/** Stats per hero over the last 10 matches with that hero (a swap counts for both heroes), most played first. */
export function honestByHero(matches, window = 10) {
  const heroes = [...new Set(matches.flatMap((m) => m.heroKeys))];
  return heroes.map((hero) => ({ hero, values: honestValues(matches.filter((m) => m.heroKeys.includes(hero)).sort((a, b) => time(a.playedAt) - time(b.playedAt)).slice(-window)) }))
    .sort((a, b) => (b.values.matches - a.values.matches) || (a.hero < b.hero ? 1 : -1));
}

/**
 * Lines for when a score moved one way and the matching number didn't follow, comparing the last 5 matches with
 * the 5 before (only reports from the best model have scores here).
 */
export function disagreements(matches) {
  const sorted = [...matches].sort((a, b) => time(a.playedAt) - time(b.playedAt));
  if (sorted.length < 10) return [];
  const recent = sorted.slice(-5);
  const before = sorted.slice(-10, -5);
  const change = (score) => {
    const now = recent.map(score).filter((v) => v != null);
    const then = before.map(score).filter((v) => v != null);
    return now.length >= 3 && then.length >= 3 ? average(now) - average(then) : null;
  };
  const [now, then] = [honestValues(recent), honestValues(before)];
  const lines = [];
  const quality = change((m) => m.scores.deathQuality ?? null);
  if (quality != null && now.firstDeathRate != null && then.firstDeathRate != null) {
    if (quality >= 0.5 && now.firstDeathRate >= then.firstDeathRate - 0.025) {
      lines.push(`Your death-quality score rose ${quality.toFixed(1)}, but you still die first in ${percent(now.firstDeathRate)} of fights (was ${percent(then.firstDeathRate)}).`);
    } else if (quality <= -0.5 && now.firstDeathRate <= then.firstDeathRate - 0.05) {
      lines.push(`Your death-quality score dropped ${(-quality).toFixed(1)}, yet you die first less often: ${percent(now.firstDeathRate)} of fights (was ${percent(then.firstDeathRate)}).`);
    }
  }
  const overall = change((m) => m.overall);
  if (overall != null && now.deathsPer10 != null && then.deathsPer10 != null) {
    if (overall >= 0.5 && now.deathsPer10 >= then.deathsPer10 - 0.25) {
      lines.push(`Your overall score rose ${overall.toFixed(1)}, but you die ${now.deathsPer10.toFixed(1)} times per 10 minutes (was ${then.deathsPer10.toFixed(1)}).`);
    } else if (overall <= -0.5 && now.deathsPer10 <= then.deathsPer10 - 0.5) {
      lines.push(`Your overall score dropped ${(-overall).toFixed(1)}, yet you die less: ${now.deathsPer10.toFixed(1)} times per 10 minutes (was ${then.deathsPer10.toFixed(1)}).`);
    }
  }
  return lines;
}

// ---------- Sessions ----------

/**
 * A match that starts less than 30 minutes after the previous one ended belongs to the same session; a break this
 * long or longer starts a new one. (When a match's length is unknown, its start counts as its end.)
 */
export const SESSION_GAP = 30 * 60 * 1000;
export const TILT_STREAK = 2;
export const MINIMUM_TO_COMPARE = 3;

/** Your own matches, with result, score and length (port of SessionMath.Played.from). */
export const played = (matches) => matches.filter((m) => !m.isReference).map((m) => ({
  id: m.id, playedAt: m.playedAt, result: m.result ?? 'unknown', overall: latestCompletedRun(m)?.overallScore ?? null,
  duration: m.stats?.durationSeconds ?? m.video?.durationSeconds ?? null,
}));

const endedAt = (match) => time(match.playedAt) + (match.duration ?? 0) * 1000;

/** Consecutive losses directly before `index`. Draws end a streak; unknown results are skipped. */
export function lossesInARow(index, matches) {
  let count = 0;
  for (const match of matches.slice(0, index).reverse()) {
    if (match.result === 'loss') count += 1;
    else if (match.result === 'unknown') continue;
    else return count;
  }
  return count;
}

export function sessions(list) {
  const result = [];
  for (const match of [...list].sort((a, b) => time(a.playedAt) - time(b.playedAt))) {
    const last = result.at(-1)?.at(-1);
    if (last && time(match.playedAt) - endedAt(last) < SESSION_GAP) result.at(-1).push(match);
    else result.push([match]);
  }
  return result.map((matches) => ({ matches, start: matches[0].playedAt, trailingLosses: lossesInARow(matches.length, matches),
    wins: matches.filter((m) => m.result === 'win').length, losses: matches.filter((m) => m.result === 'loss').length }));
}

export function sessionGroup(matches) {
  const decided = matches.filter((m) => m.result === 'win' || m.result === 'loss');
  const scores = matches.map((m) => m.overall).filter((v) => v != null);
  const wins = decided.filter((m) => m.result === 'win').length;
  return { matches: matches.length, wins, decided: decided.length, winRate: decided.length ? wins / decided.length : null,
    averageOverall: average(scores), scored: scores.length };
}

export function tilt(list) {
  const onStreak = [];
  const otherwise = [];
  for (const session of sessions(list)) {
    session.matches.forEach((match, index) => (lossesInARow(index, session.matches) >= TILT_STREAK ? onStreak : otherwise).push(match));
  }
  const result = { onStreak: sessionGroup(onStreak), otherwise: sessionGroup(otherwise) };
  result.canCompare = result.onStreak.matches >= MINIMUM_TO_COMPARE && result.otherwise.matches >= MINIMUM_TO_COMPARE;
  return result;
}

export function longestLossStreak(list) {
  let longest = 0;
  let current = 0;
  for (const match of [...list].sort((a, b) => time(a.playedAt) - time(b.playedAt))) {
    if (match.result === 'loss') { current += 1; longest = Math.max(longest, current); } else if (match.result !== 'unknown') current = 0;
  }
  return longest;
}

/** The session you are in, if your last match ended less than 30 minutes ago. */
export function currentSession(list, now = new Date()) {
  const last = sessions(list).at(-1);
  return last && time(now) - endedAt(last.matches.at(-1)) < SESSION_GAP ? last : null;
}

/** Where each match sits in its session: game number and losses in a row before it. */
export function slots(list) {
  const map = new Map();
  for (const session of sessions(list)) {
    session.matches.forEach((m, index) => map.set(m.id, { game: index + 1, lossesBefore: lossesInARow(index, session.matches) }));
  }
  return map;
}

const row = (label, matches, byID) => ({ label, group: sessionGroup(matches), stats: honestValues(matches.map((m) => byID.get(m.id)).filter(Boolean)) });
const index = (honest) => new Map(honest.map((m) => [m.id, m]));

/** Rows by game number in the session: 1st, 2nd, 3rd and 4th or later (empty ones left out). */
export function gameRows(list, honest = []) {
  const byID = index(honest);
  const buckets = [[], [], [], []];
  for (const session of sessions(list)) session.matches.forEach((m, i) => buckets[Math.min(i, 3)].push(m));
  return ['1st match', '2nd match', '3rd match', '4th and later'].map((label, i) => [label, buckets[i]]).filter(([, b]) => b.length).map(([label, b]) => row(label, b, byID));
}

/** Matches right after 2+ losses in a row in the same session, and all the others. */
export function streakRows(list, honest = []) {
  const byID = index(honest);
  const where = slots(list);
  const on = list.filter((m) => (where.get(m.id)?.lossesBefore ?? 0) >= TILT_STREAK);
  const off = list.filter((m) => (where.get(m.id)?.lossesBefore ?? 0) < TILT_STREAK);
  return { onStreak: row(`After ${TILT_STREAK}+ losses in a row`, on, byID), otherwise: row('Otherwise', off, byID) };
}

export const DROP_OFF = { sessions: 10, side: 5, winRateDrop: 0.15, deathsRise: 0.20 };

export function dropOffLine(drop) {
  const parts = [];
  if (drop.winRateBefore != null && drop.winRateAfter != null) parts.push(`you win ${percent(drop.winRateAfter)} of matches instead of ${percent(drop.winRateBefore)}`);
  if (drop.deathsBefore != null && drop.deathsAfter != null) parts.push(`you die ${drop.deathsAfter.toFixed(1)} times per 10 minutes instead of ${drop.deathsBefore.toFixed(1)}`);
  return `From game ${drop.game} on ${parts.join(' and ')} (${drop.sessions} sessions went that long). Stop after game ${drop.game - 1}.`;
}

/**
 * The game number from which your win rate drops by 15 points or more, or your deaths per 10 minutes rise by 20 % or
 * more, compared with the games before it. When several pass, the clearest drop wins; a tie goes to the earlier game.
 * Null until there are 10 sessions; a side only counts with 5 matches (decided ones for the win rate, ones with a
 * known length and death count for deaths).
 */
export function dropOff(list, honest = []) {
  const all = sessions(list);
  const longest = Math.max(0, ...all.map((s) => s.matches.length));
  if (all.length < DROP_OFF.sessions || longest < 2) return null;
  const byID = index(honest);
  let best = null;
  for (let game = 2; game <= longest; game += 1) {
    const before = all.flatMap((s) => s.matches.slice(0, game - 1));
    const after = all.flatMap((s) => s.matches.slice(game - 1));
    const [early, late] = [sessionGroup(before), sessionGroup(after)];
    let strength = 0;
    const drop = { game, sessions: all.filter((s) => s.matches.length >= game).length, winRateBefore: null, winRateAfter: null, deathsBefore: null, deathsAfter: null };
    if (early.decided >= DROP_OFF.side && late.decided >= DROP_OFF.side && early.winRate - late.winRate >= DROP_OFF.winRateDrop - 1e-9) {
      Object.assign(drop, { winRateBefore: early.winRate, winRateAfter: late.winRate });
      strength = Math.max(strength, (early.winRate - late.winRate) / DROP_OFF.winRateDrop);
    }
    const timed = (matches) => matches.map((m) => byID.get(m.id)).filter((m) => m && m.minutes != null && m.deaths != null);
    const [hb, ha] = [timed(before), timed(after)];
    if (hb.length >= DROP_OFF.side && ha.length >= DROP_OFF.side) {
      const [d1, d2] = [honestValues(hb).deathsPer10, honestValues(ha).deathsPer10];
      if (d1 != null && d2 != null && d1 > 0 && d2 >= d1 * (1 + DROP_OFF.deathsRise) - 1e-9) {
        Object.assign(drop, { deathsBefore: d1, deathsAfter: d2 });
        strength = Math.max(strength, (d2 / d1 - 1) / DROP_OFF.deathsRise);
      }
    }
    if (strength > 0 && strength > (best?.strength ?? 0) + 1e-9) best = { strength, drop };
  }
  return best ? { ...best.drop, line: dropOffLine(best.drop) } : null;
}

/** What to know before the next match: where it falls against your drop-off, and a loss streak you're on. */
export function sessionWarnings(list, honest = [], now = new Date()) {
  const current = currentSession(list, now);
  const next = (current?.matches.length ?? 0) + 1;
  const lines = [];
  const drop = dropOff(list, honest);
  if (drop && next >= drop.game) lines.push(`This is game ${next} of your session. ${drop.line}`);
  if (current && current.trailingLosses >= TILT_STREAK) {
    let line = `You lost ${current.trailingLosses} in a row this session.`;
    const t = tilt(list);
    if (t.canCompare && t.onStreak.winRate != null && t.otherwise.winRate != null) {
      line += ` After ${TILT_STREAK}+ losses in a row you won ${percent(t.onStreak.winRate)} of matches, against ${percent(t.otherwise.winRate)} otherwise.`;
    }
    lines.push(line);
  }
  return lines;
}
