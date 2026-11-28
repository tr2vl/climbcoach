// The match story and the swap coach (port of MatchStoryFacts, SwapAdvice and SwapInputs). The numbers the head
// coach may quote are worked out on this PC; the model never counts anything itself.
import { HEROES, hero as heroByKey } from '../../shared/catalog.js';
import { bannedPhrases, formatTimestamp, parseTimestamp } from '../../shared/rubric.js';
import { firstDeathSide } from './specialists.js';

const heroName = (key) => heroByKey(key)?.name ?? key;
const fold = (value) => String(value ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** The roster hero with exactly this name. */
export const exactHeroKey = (name) => HEROES.find((h) => fold(h.name) === fold(name))?.key ?? null;

/** Local numbers N1, N2, … from the fights, your deaths and (when the kill feed was read) who died first. */
export function localFacts(timeline, team = { ally: [], enemy: [] }) {
  const facts = [];
  const fights = timeline.fights;
  const deaths = timeline.deaths.map((d) => d.time);
  const percent = (part, whole) => `${Math.round((part / whole) * 100)} %`;
  if (fights.length) {
    const won = fights.filter((f) => f.outcome === 'won').length;
    const lost = fights.filter((f) => f.outcome === 'lost').length;
    facts.push(`Your team won ${won} of ${fights.length} fights and lost ${lost} of ${fights.length}.`);
    const died = fights.filter((f) => deaths.some((t) => t >= f.start - 2 && t <= f.end + 2)).length;
    facts.push(`You died in ${died} of ${fights.length} fights (${percent(died, fights.length)}).`);
    if (team.ally.length || team.enemy.length) {
      const sides = fights.map((f) => firstDeathSide(f.start, f.end, deaths, team.ally, team.enemy)).filter(Boolean);
      if (sides.length) {
        const first = sides.filter((s) => s === 'you').length;
        facts.push(`You died first in ${first} of ${sides.length} fights where someone died (${percent(first, sides.length)}).`);
      }
    }
  }
  if (deaths.length) facts.push(`You died ${deaths.length} times.`);
  return facts.map((text, index) => ({ id: `N${index + 1}`, text }));
}

/** Counts and percentages in a text: "4 of 7", "57 %". */
export function storyNumbers(text) {
  return [...String(text).matchAll(/\b\d+ of \d+\b|\b\d+ ?%/g)].map((m) => m[0].replace('%', ' %').replace('  ', ' '));
}

/**
 * Keeps fights with a real number and a deciding moment inside that fight (5 s of slack), and patterns whose every
 * count and percentage is one of the local numbers. At most 4 patterns.
 */
export function validateStory(story, { timeline, facts, duration }, issues) {
  const kept = { fights: [], patterns: [] };
  const seen = new Set();
  for (const fight of story?.fights ?? []) {
    const range = timeline.fights[fight.fight - 1];
    const time = parseTimestamp(fight.decidingMoment);
    if (!range || seen.has(fight.fight) || time == null || time > duration + 1) {
      issues.push({ severity: 'corrected', message: `Match story: fight ${fight.fight} dropped (no such fight or no valid deciding moment).` });
      continue;
    }
    if (time < range.start - 5 || time > range.end + 5) {
      issues.push({ severity: 'corrected', message: `Match story: fight ${fight.fight} dropped: its deciding moment ${fight.decidingMoment} is outside the fight.` });
      continue;
    }
    if (bannedPhrases(fight.myPart).length) continue;
    seen.add(fight.fight);
    kept.fights.push({ fight: fight.fight, outcome: fight.outcome, myPart: fight.myPart, decidingMoment: fight.decidingMoment });
  }
  kept.fights.sort((a, b) => a.fight - b.fight);
  const allowed = new Set(facts.flatMap((f) => storyNumbers(f.text)));
  const ids = new Set(facts.map((f) => f.id));
  for (const pattern of story?.patterns ?? []) {
    const unknown = storyNumbers(pattern.text).filter((n) => !allowed.has(n));
    if (unknown.length || bannedPhrases(pattern.text).length || !String(pattern.text ?? '').trim()) {
      issues.push({ severity: 'corrected', message: `Match story pattern dropped: ${unknown.length ? `${unknown.join(', ')} isn't one of the local numbers.` : 'empty or a banned phrase.'}` });
      continue;
    }
    kept.patterns.push({ text: pattern.text, factIds: (pattern.factIds ?? []).filter((id) => ids.has(id)) });
  }
  kept.patterns = kept.patterns.slice(0, 4);
  return kept;
}

/** The fights and local numbers as prompt lines for the head coach. */
export function storyPromptText(timeline, facts) {
  const lines = [];
  if (timeline.fights.length) {
    lines.push('Fights (numbered):');
    timeline.fights.forEach((f, index) => lines.push(`${index + 1}. ${formatTimestamp(f.start)} to ${formatTimestamp(f.end)} (${f.outcome}, kills ${f.killsFor} for and ${f.killsAgainst} against)`));
  }
  if (facts.length) {
    lines.push('Local numbers (computed on the player\'s computer; quote them exactly, never count anything yourself):');
    lines.push(...facts.map((f) => `${f.id}: ${f.text}`));
  }
  return lines.join('\n');
}

/**
 * Checks the swap coach's advice: the hero must be on the roster (and in your pool unless marked worth learning);
 * every reason needs a timestamp within 5 s of a moment of this match (a death, a finding or an enemy hero seen).
 * Reasons without one are dropped; advice with no reason left is unclear.
 */
export function validateSwap(advice, { pool, moments, duration }, issues) {
  if (!advice) return null;
  const clean = { verdict: advice.verdict, hero: advice.hero ?? '', worthLearning: Boolean(advice.worthLearning), at: advice.at ?? '', reasons: [] };
  clean.reasons = (advice.reasons ?? []).filter((reason) => {
    const time = parseTimestamp(reason.timestamp);
    const ok = time != null && time <= duration + 1 && moments.some((m) => Math.abs(m - time) <= 5) && !bannedPhrases(reason.text).length;
    if (!ok) issues.push({ severity: 'corrected', message: `Swap reason at "${reason.timestamp}" dropped: it doesn't point at a moment of this match.` });
    return ok;
  }).map((r) => ({ timestamp: r.timestamp, text: r.text }));
  if (clean.verdict === 'swap') {
    const key = exactHeroKey(clean.hero);
    if (!key) {
      issues.push({ severity: 'corrected', message: `Swap advice set to unclear: "${clean.hero}" isn't a hero on the roster.` });
      return { verdict: 'unclear', hero: '', worthLearning: false, at: '', reasons: clean.reasons };
    }
    clean.hero = heroName(key);
    if (!pool.includes(key)) clean.worthLearning = true;
    const at = parseTimestamp(clean.at);
    if (at == null || at > duration + 1) {
      const times = clean.reasons.map((r) => parseTimestamp(r.timestamp)).filter((t) => t != null);
      clean.at = times.length ? formatTimestamp(Math.min(...times)) : '';
    }
  } else {
    Object.assign(clean, { hero: '', worthLearning: false, at: '' });
  }
  if (!clean.reasons.length && clean.verdict !== 'unclear') {
    issues.push({ severity: 'corrected', message: 'Swap advice set to unclear: no reason points at a moment of this match.' });
    return { verdict: 'unclear', hero: '', worthLearning: false, at: '', reasons: [] };
  }
  return clean;
}

/**
 * The swap coach's prompt block: your heroes and swaps, the enemy heroes seen, your deaths per killer, your pool,
 * your results per hero, win and pick rates at your rank (OverFast) and the cached kits.
 */
export function swapPromptText(inputs, { heroes, swaps = [], enemies = [], deaths = [] }) {
  const lines = [];
  const played = heroes.map(heroName).join(', ');
  lines.push(`Heroes the player played: ${played || 'unknown'}.${swaps.length ? ` Swaps: ${swaps.map((s) => `${formatTimestamp(s.time)} to ${heroName(s.heroKey)}`).join(', ')}.` : ''}`);
  if (enemies.length) lines.push(`Enemy heroes seen: ${enemies.map((e) => `${formatTimestamp(e.time)} ${e.heroKeys.map(heroName).join(', ')}`).join('; ')}.`);
  const killers = new Map();
  for (const d of deaths) if (d.killerHero) killers.set(d.killerHero, (killers.get(d.killerHero) ?? 0) + 1);
  if (killers.size) {
    lines.push(`The player's deaths by killer hero (counted on their computer): ${[...killers].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0])).map(([k, n]) => `${k} ${n}`).join(', ')}.`);
  }
  if (inputs.pool?.length) lines.push(`The player's hero pool: ${inputs.pool.map(heroName).join(', ')}.`);
  if (inputs.results?.length) lines.push(`The player's results per hero (their saved matches): ${inputs.results.join('; ')}.`);
  if (inputs.meta?.length) {
    const date = inputs.metaDate ? `, ${new Date(inputs.metaDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}` : '';
    lines.push(`Win and pick rates at the player's rank and role (OverFast, from Blizzard's public statistics${date}): ${inputs.meta.join('; ')}.`);
  }
  if (inputs.kits?.length) lines.push(`Current kits (OverFast, from Blizzard's hero pages; trust them over your training knowledge): ${inputs.kits.join('; ')}.`);
  return lines.join('\n');
}
