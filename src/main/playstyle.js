// A blunt weekly review of how you play (port of PlaystyleService): a summary and 3 tendencies, each pointing at
// matches and moments of the week, and how they relate to the habit you train. One text-only request on a flash
// model (gemini-3.8-flash, gemini-3.5-flash-lite when it's busy or out of requests); match reports keep Gemini 4
// Hydrogen's requests. It never picks the habit; the coach's struggle finder does.
import path from 'node:path';
import { gameMap, heroName } from '../shared/catalog.js';
import { deathsOf, findingsOf, latestCompletedRun } from '../shared/match.js';
import { BANNED_PHRASES, bannedPhrases, categoryName, formatTimestamp, parseTimestamp } from '../shared/rubric.js';
import { honestMatch, honestValues } from '../shared/sessions.js';
import { cue } from '../shared/training.js';
import { weekStart as startOfWeek } from '../shared/progress.js';
import { GeminiEngine } from './gemini/engine.js';
import { makeRequest, part } from './gemini/request.js';
import { decodeAnswer } from './analysis/schemas.js';
import { readJSON, writeJSON } from './jsonfile.js';

export const PLAYSTYLE_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
export const MINIMUM_MATCHES = 2;
const TOLERANCE = 2;
const WEEK = 7 * 86_400_000;

export const PLAYSTYLE_ERRORS = {
  tooFewMatches: 'A playstyle review needs at least 2 analysed matches in the week.',
  nothingUsable: 'Gemini\'s review didn\'t point at moments of your matches, so it wasn\'t kept. Try again later.',
  missingKey: 'Add your free Gemini API key in Settings first.',
};

/**
 * The week's input from your saved matches: their newest reports' top mistakes, other confident mistakes and deaths
 * (up to 8 moments each), the week's honest stats and your habit.
 */
export function playstyleInput(weekStart, matches, habit = null) {
  const start = new Date(weekStart).getTime();
  const week = matches.filter((m) => !m.isReference && latestCompletedRun(m) && new Date(m.playedAt).getTime() >= start && new Date(m.playedAt).getTime() < start + WEEK)
    .sort((a, b) => new Date(a.playedAt) - new Date(b.playedAt));
  const items = week.map((match, index) => {
    const run = latestCompletedRun(match);
    const findings = findingsOf(run).filter((f) => f.kind === 'mistake' && f.confidence !== 'low' && !f.isDisputed)
      .sort((a, b) => ((a.topRank || 99) - (b.topRank || 99)) || (b.impact - a.impact));
    const moments = [...findings.map((f) => ({ time: f.timestamp, text: `${categoryName(f.category)} mistake: ${f.evidence}` })),
      ...deathsOf(run).map((d) => ({ time: d.timestamp, text: `death (${d.cause}, avoidable ${d.avoidable})` }))].slice(0, 8).sort((a, b) => a.time - b.time);
    const date = new Date(match.playedAt).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    const result = match.result && match.result !== 'unknown' ? match.result.charAt(0).toUpperCase() + match.result.slice(1) : null;
    const label = [date, gameMap(match.mapKey)?.name, match.heroKeys?.[0] ? heroName(match.heroKeys[0]) : null, result].filter(Boolean).join(' · ');
    return { id: `M${index + 1}`, label, moments };
  });
  const values = honestValues(week.map(honestMatch).filter(Boolean));
  const stats = [];
  if (values.deathsPer10 != null) stats.push(`${values.deathsPer10.toFixed(1)} deaths per 10 minutes.`);
  if (values.firstDeathRate != null) stats.push(`Died first in ${Math.round(values.firstDeathRate * 100)} % of fights.`);
  return { weekStart: new Date(start).toISOString(), matches: items, stats, habit: habit ? cue(habit) : null };
}

export function playstylePrompt(input) {
  const lines = [
    'You are the head coach of ClimbCoach writing a weekly review of how one Overwatch player plays. Below are this week\'s analysed matches (M1, M2, ...) with the key moments from their reports, and numbers worked out on the player\'s computer.',
    '',
    'Write:',
    '- summary: 2 to 4 blunt sentences on what the player\'s play keeps looking like across these matches. Critique the play, not the person. No filler praise.',
    '- tendencies: exactly 3 recurring tendencies, one sentence each, with refs: the match id and timestamp of every listed moment where it shows (at least one each). Only moments from the list.',
    '- habitRelation: one sentence on how these tendencies relate to the habit the player trains. Don\'t suggest another habit.',
    `Quote numbers only from the numbers listed; never count anything yourself. Never use these phrases: ${BANNED_PHRASES.join(', ')}.`,
    '',
  ];
  if (input.habit) lines.push(`The habit the player trains: ${input.habit}`);
  if (input.stats.length) lines.push(`Numbers for the week: ${input.stats.join(' ')}`);
  lines.push('');
  for (const match of input.matches) {
    lines.push(`${match.id}: ${match.label}`);
    lines.push(...match.moments.map((m) => `  ${formatTimestamp(m.time)} ${m.text}`));
  }
  return lines.join('\n');
}

export const playstyleSchema = { type: 'object', properties: {
  summary: { type: 'string' },
  tendencies: { type: 'array', items: { type: 'object', properties: {
    text: { type: 'string' },
    refs: { type: 'array', items: { type: 'object', properties: { match: { type: 'string' }, timestamp: { type: 'string', description: 'm:ss' } }, required: ['match', 'timestamp'] } },
  }, required: ['text', 'refs'] } },
  habitRelation: { type: 'string' },
}, required: ['summary', 'tendencies', 'habitRelation'] };

/**
 * Keeps references that name a match of the week and a listed moment (within 2 s), tendencies with at least one such
 * reference (at most 3), and no banned phrases. Throws when nothing usable is left.
 */
export function validatePlaystyle(answer, input) {
  if (!String(answer.summary ?? '').trim() || bannedPhrases(answer.summary).length) throw new Error(PLAYSTYLE_ERRORS.nothingUsable);
  const byID = new Map(input.matches.map((m) => [m.id, m]));
  const tendencies = (answer.tendencies ?? []).map((tendency) => {
    if (bannedPhrases(tendency.text).length) return null;
    const refs = (tendency.refs ?? []).map((ref) => ({ match: String(ref.match ?? '').trim().toUpperCase(), timestamp: ref.timestamp })).filter((ref) => {
      const match = byID.get(ref.match);
      const time = parseTimestamp(ref.timestamp);
      return match && time != null && match.moments.some((m) => Math.abs(m.time - time) <= TOLERANCE);
    });
    return refs.length ? { text: tendency.text, refs } : null;
  }).filter(Boolean).slice(0, 3);
  if (!tendencies.length) throw new Error(PLAYSTYLE_ERRORS.nothingUsable);
  return {
    summary: answer.summary, tendencies, habitRelation: bannedPhrases(answer.habitRelation ?? '').length ? '' : answer.habitRelation ?? '',
    matchLabels: Object.fromEntries(input.matches.map((m) => [m.id, m.label])),
  };
}

export async function reviewPlaystyle(input, engine) {
  if (input.matches.length < MINIMUM_MATCHES) throw new Error(PLAYSTYLE_ERRORS.tooFewMatches);
  const { result, model } = await engine.generate(makeRequest({ system: playstylePrompt(input), parts: [part.text('Write the weekly review. Answer with the JSON.')], schema: playstyleSchema }));
  return { ...validatePlaystyle(decodeAnswer(result.text), input), model };
}

/** The weekly reviews, saved next to the database (playstyle.json: week start → review). */
export class Playstyles {
  constructor({ db, folder, keys, state, settings, notify = () => {}, makeEngine = (options) => new GeminiEngine(options) }) {
    Object.assign(this, { db, keys, state, settings, notify, makeEngine });
    this.file = folder ? path.join(folder, 'playstyle.json') : null;
    this.data = { reviews: {}, triedWeek: null, ...(this.file ? readJSON(this.file, {}) : {}) };
    this.writing = null;
  }

  #save() {
    if (this.file) writeJSON(this.file, this.data);
    this.notify(this.view());
  }

  view() {
    return { reviews: this.data.reviews, writing: this.writing };
  }

  async write(weekStart) {
    const key = this.keys.read('gemini');
    if (!key) throw new Error(PLAYSTYLE_ERRORS.missingKey);
    const week = new Date(weekStart).toISOString();
    this.writing = week;
    this.notify(this.view());
    try {
      const habit = this.db.data.habits.filter((h) => !h.endedAt).sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt))[0] ?? null;
      const input = playstyleInput(week, this.db.data.matches, habit);
      const engine = this.makeEngine({ apiKey: key, models: PLAYSTYLE_MODELS, state: this.state });
      this.data.reviews[week] = { ...(await reviewPlaystyle(input, engine)), writtenAt: new Date().toISOString() };
      return this.data.reviews[week];
    } finally {
      this.writing = null;
      this.#save();
    }
  }

  /**
   * On the first start after a week ends, reviews that week once (when it has 2 or more analysed matches and no review
   * yet). A failure isn't retried until the next week; the button on Progress can still run it.
   */
  async writeIfDue(now = new Date()) {
    if (this.state.accountRefusedRecently?.()) return null;
    const lastWeek = startOfWeek(new Date(now.getTime() - WEEK)).toISOString();
    if (this.data.triedWeek === lastWeek || this.data.reviews[lastWeek]) return null;
    if (playstyleInput(lastWeek, this.db.data.matches).matches.length < MINIMUM_MATCHES || !this.keys.read('gemini')) return null;
    this.data.triedWeek = lastWeek;
    this.#save();
    return this.write(lastWeek).catch(() => null);
  }
}
