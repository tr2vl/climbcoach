// Patch radar and hero kit changes (port of PatchRadar and HeroKitWatch). Pure functions.
import { heroName } from './catalog.js';

export const WIN_THRESHOLD = 2.0;
const DAY = 86_400_000;

const pickJumped = (before, now) => Math.abs(now - before) >= 0.5 && Math.abs(now - before) >= 0.3 * Math.max(before, 0.1);

/** Snapshot 6+ days older than the newest (else the oldest one at least 2 days older). */
export function baseline(history) {
  const latest = history.at(-1);
  if (!latest) return null;
  const older = history.slice(0, -1).filter((s) => new Date(latest.date) - new Date(s.date) >= 2 * DAY);
  return [...older].reverse().find((s) => new Date(latest.date) - new Date(s.date) >= 6 * DAY) ?? older[0] ?? null;
}

export function shifts(history, heroes = null) {
  const latest = history.at(-1);
  const base = baseline(history);
  if (!latest || !base) return [];
  return (heroes ?? Object.keys(latest.stats)).map((key) => {
    const now = latest.stats[key];
    const before = base.stats[key];
    if (!now || !before) return null;
    const shift = { heroKey: key, since: base.date, winBefore: before.winrate, winNow: now.winrate, pickBefore: before.pickrate, pickNow: now.pickrate };
    shift.winDelta = shift.winNow - shift.winBefore;
    shift.pickDelta = shift.pickNow - shift.pickBefore;
    shift.kind = shift.winDelta >= WIN_THRESHOLD ? 'stronger' : shift.winDelta <= -WIN_THRESHOLD ? 'weaker'
      : pickJumped(shift.pickBefore, shift.pickNow) ? (shift.pickDelta > 0 ? 'morePicked' : 'lessPicked') : 'steady';
    return shift;
  }).filter(Boolean).sort((a, b) => Math.abs(b.winDelta) - Math.abs(a.winDelta));
}

const normalized = (text) => String(text).toLowerCase().replace(/[^a-z0-9]/g, '');

export function kitDiff(old, next, heroKey, date) {
  const compare = (before, after, part) => [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().map((item) => {
    const was = before[item];
    const now = after[item];
    if (was == null && now != null) return { heroKey, part, item, kind: 'added', before: null, after: now, detectedAt: date };
    if (was != null && now == null) return { heroKey, part, item, kind: 'removed', before: was, after: null, detectedAt: date };
    if (was != null && normalized(was) !== normalized(now)) return { heroKey, part, item, kind: 'changed', before: was, after: now, detectedAt: date };
    return null;
  }).filter(Boolean);
  const hitpoints = [...new Set([...Object.keys(old.hitpoints ?? {}), ...Object.keys(next.hitpoints ?? {})])].sort()
    .filter((key) => old.hitpoints?.[key] !== next.hitpoints?.[key])
    .map((key) => ({ heroKey, part: 'hitpoints', item: key.charAt(0).toUpperCase() + key.slice(1), kind: 'changed',
      before: old.hitpoints?.[key] != null ? String(old.hitpoints[key]) : null, after: next.hitpoints?.[key] != null ? String(next.hitpoints[key]) : null, detectedAt: date }));
  return [...compare(old.abilities ?? {}, next.abilities ?? {}, 'ability'), ...compare(old.perks ?? {}, next.perks ?? {}, 'perk'), ...hitpoints];
}

export function kitChangeSummary(change) {
  const name = heroName(change.heroKey);
  if (change.part === 'hitpoints') return `${name}: ${change.item} ${change.before ?? '–'} → ${change.after ?? '–'}`;
  if (change.kind === 'added') return `${name}: new ${change.part} ${change.item}`;
  if (change.kind === 'removed') return `${name}: ${change.part} ${change.item} removed`;
  return `${name}: ${change.item} description changed`;
}

/** OverFast's division for a rank; it has no Champion bracket. */
export function metaQuery(rank, region = 'europe', platform = 'pc') {
  const division = rank?.tier ? (rank.tier === 'champion' ? 'grandmaster' : rank.tier) : null;
  return { division, region, platform, gamemode: 'competitive' };
}

export const queryKey = (q) => `${q.division ?? 'all'}|${q.region}|${q.platform}|${q.gamemode}`;
export const queryLabel = (q) => [q.division ? q.division.charAt(0).toUpperCase() + q.division.slice(1) : 'All ranks',
  q.region.charAt(0).toUpperCase() + q.region.slice(1), q.platform.toUpperCase(), 'Competitive'].join(' · ');

/**
 * What the swap coach is given (port of SwapInputs.make): your pool, your results per hero over your own matches,
 * the cached win and pick rates at the rank of the match's role (most picked 12 of that role plus your pool), and
 * the cached kits of the heroes played and your pool, as ability names. Nothing here is sent anywhere but the
 * report's prompt.
 */
export function swapInputs({ match, profile, matches, heroStats = [], kits = {}, heroRole = () => null }) {
  const pool = [...new Set((profile.roles ?? []).flatMap((r) => r.heroKeys ?? []))];
  const perHero = new Map();
  for (const m of matches.filter((x) => !x.isReference && x.result && x.result !== 'unknown')) {
    for (const hero of new Set(m.heroKeys ?? [])) {
      const entry = perHero.get(hero) ?? { matches: 0, wins: 0, losses: 0 };
      entry.matches += 1;
      if (m.result === 'win') entry.wins += 1;
      if (m.result === 'loss') entry.losses += 1;
      perHero.set(hero, entry);
    }
  }
  const results = [...perHero].sort((a, b) => (b[1].matches - a[1].matches) || (a[0] < b[0] ? 1 : -1)).slice(0, 8)
    .map(([hero, e]) => `${heroName(hero)}: ${e.matches} matches, ${e.wins} wins, ${e.losses} losses`);
  const rank = (profile.roles ?? []).find((r) => r.role === match.role)?.rank ?? null;
  const key = queryKey(metaQuery(rank, profile.region ?? 'europe', profile.platform === 'console' ? 'console' : 'pc'));
  const snapshot = heroStats.filter((s) => s.query === key).sort((a, b) => new Date(a.fetchedAt) - new Date(b.fetchedAt)).at(-1) ?? null;
  const rows = snapshot ? Object.entries(snapshot.stats).filter(([hero]) => heroRole(hero) === match.role) : [];
  const picked = [...rows].sort((a, b) => b[1].pickrate - a[1].pickrate).slice(0, 12);
  const chosen = [...picked, ...rows.filter(([hero]) => pool.includes(hero))].filter((row, i, all) => all.findIndex((r) => r[0] === row[0]) === i);
  const meta = chosen.map(([hero, s]) => `${heroName(hero)}: ${s.winrate.toFixed(1)} % win rate, ${s.pickrate.toFixed(1)} % pick rate`);
  const kitLines = [...new Set([...(match.heroKeys ?? []), ...pool])].map((hero) => {
    const abilities = Object.keys(kits[hero]?.abilities ?? {});
    return abilities.length ? `${heroName(hero)}: ${abilities.sort().join(', ')}` : null;
  }).filter(Boolean);
  return { pool, results, meta, kits: kitLines, metaDate: snapshot?.fetchedAt ?? null };
}
