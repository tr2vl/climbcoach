// The eleven scored categories of the rubric (objective play since v1.5; older reports don't have it), weights, confidence, the overall score, honesty rules and
// video timestamps (port of RubricCategory, ScoreAggregator, ScoreBand, HonestyRules, MatchTimestamp).
import { capitalize, RANK_TIERS, rankText } from './catalog.js';

export const CATEGORIES = ['aim', 'movement', 'positioning', 'engagement', 'targetPriority', 'cooldowns', 'ultEconomy', 'gameSense', 'deathQuality', 'heroMechanics', 'objectivePlay'];

const NAMES = {
  aim: 'Aim', movement: 'Movement', positioning: 'Positioning', engagement: 'Engagement & tempo',
  targetPriority: 'Target priority', cooldowns: 'Cooldown discipline', ultEconomy: 'Ultimate economy',
  gameSense: 'Game sense & awareness', deathQuality: 'Death quality', heroMechanics: 'Hero mechanics', objectivePlay: 'Objective play',
};
export const categoryName = (category) => NAMES[category] ?? category;

/** Weights from the rubric's "Overall score" table (v1.5). Tank uses the DPS weights. */
export function weight(category, role) {
  const support = role === 'support';
  return {
    aim: support ? 7 : 13, movement: 7, positioning: support ? 15 : 14, engagement: 11,
    targetPriority: support ? 13 : 9, cooldowns: support ? 9 : 8, ultEconomy: support ? 9 : 7,
    gameSense: 8, deathQuality: support ? 9 : 11, heroMechanics: 4, objectivePlay: 8,
  }[category];
}

export const CONFIDENCES = ['high', 'medium', 'low'];
export const confidenceRank = (c) => ({ high: 2, medium: 1, low: 0 }[c] ?? 0);

/** The note next to a category score; null when the coach is sure. */
export const scoreNote = (confidence) => ({ medium: 'Less sure', low: 'Unsure' }[confidence] ?? null);
export const scoreNoteHelp = (confidence) => ({
  high: 'The coach saw clear evidence for this score.',
  medium: 'The coach saw less clear evidence for this score than usual, so it may be a point off.',
  low: 'The coach had little clear evidence for this score. Treat it as a rough guess.',
}[confidence] ?? '');

export const MINIMUM_ASSESSED = 5;

/** Weighted mean of the assessable categories; null with fewer than 5. */
export function overallScore(scores, role) {
  const assessed = Object.entries(scores).filter(([, value]) => value >= 1 && value <= 10);
  if (assessed.length < MINIMUM_ASSESSED) return null;
  const total = assessed.reduce((sum, [category]) => sum + weight(category, role), 0);
  const weighted = assessed.reduce((sum, [category, value]) => sum + weight(category, role) * value, 0);
  return Math.round((weighted / total) * 10) / 10;
}

export function scoreBand(score) {
  const value = Math.round(score);
  if (value < 3) return 'Below typical Bronze';
  if (value < 5) return 'Bronze–Silver';
  if (value < 7) return 'Gold–Platinum';
  if (value < 9) return 'Emerald–Master';
  return 'Grandmaster–Champion';
}

// ---------- Lobby level (port of LobbyLevel and FindingBudget) ----------
// Everything rank-relative (what counts as a strength, which lobbies a fix must work in) follows the rank saved with
// each match, so the coach's expectations move up as the player climbs, for every player.

/** The lowest score of the band a tier's play matches (RUBRIC.md, "Scale"); an unranked player counts as Bronze–Silver. */
export function lobbyBand(rank) {
  switch (rank?.tier) {
    case 'gold': case 'platinum': return 5;
    case 'emerald': case 'diamond': case 'master': return 7;
    case 'grandmaster': case 'champion': return 9;
    default: return 3;
  }
}

/** The lowest score that counts as a strength: one band above the player's own (9 at the top). */
export const strengthMinimum = (rank) => Math.min(lobbyBand(rank) + 2, 9);

/** The tier the player is climbing into; null at Champion or without a rank. */
export function nextTier(rank) {
  if (!rank) return null;
  const index = RANK_TIERS.indexOf(rank.tier);
  return index >= 0 && index + 1 < RANK_TIERS.length ? RANK_TIERS[index + 1] : null;
}

export const bandText = (low) => `${low}–${low + 1}`;

/** The match-facts line every analyzer gets. */
export function lobbyLine(rank) {
  const band = lobbyBand(rank);
  const strength = `A strength is play at the ${bandText(strengthMinimum(rank))} anchor or higher (honesty rule 6).`;
  if (!rank) {
    return `- Lobby level: unranked, judged like Bronze–Silver lobbies (band ${bandText(band)}). ${strength} `
      + 'Fixes must work with the teammates of low-rank lobbies and keep working as the player climbs.';
  }
  const next = nextTier(rank);
  const lobbies = next ? `${capitalize(rank.tier)} lobbies and keep working in ${capitalize(next)} lobbies, which the player is climbing into` : `${capitalize(rank.tier)} lobbies`;
  return `- Lobby level: ${rankText(rank)} lobbies, band ${bandText(band)} (${scoreBand(band)}). ${strength} `
    + `Fixes must work in ${lobbies}, with the teammates these lobbies have.`;
}

/** Honesty rule 7: a specialist's mistakes are kept to the few that cost the most. */
export const MISTAKES_PER_CATEGORY = 3;

/** Keeps the costliest mistakes per category (impact, then confidence, then the earlier one); all strengths stay. */
export function trimFindings(findings, perCategory = MISTAKES_PER_CATEGORY) {
  const kept = new Set();
  const mistakes = findings.map((f, i) => [f, i]).filter(([f]) => f.kind === 'mistake');
  for (const category of new Set(mistakes.map(([f]) => f.category))) {
    mistakes.filter(([f]) => f.category === category)
      .sort(([a, i], [b, j]) => (b.impact - a.impact) || (confidenceRank(b.confidence) - confidenceRank(a.confidence)) || (i - j))
      .slice(0, perCategory).forEach(([, i]) => kept.add(i));
  }
  return findings.filter((f, i) => f.kind !== 'mistake' || kept.has(i));
}

/** Rule 6: moments of the same good habit a category needs before its strengths are shown. */
export const STRENGTH_MOMENTS = 2;
export const FILLER_PRAISE = ['great job', 'good job', 'well done', 'nice work', 'good effort', 'keep it up', 'you\'re doing great',
  'don\'t be too hard on yourself', 'solid game overall', 'overall not bad', 'amazing', 'awesome', 'fantastic', 'impressive', 'proud of you'];
export const PERSONAL_ATTACKS = ['you suck', 'you\'re bad', 'trash', 'hopeless', 'no talent'];
export const BANNED_PHRASES = [...FILLER_PRAISE, ...PERSONAL_ATTACKS];

/** Banned phrases in `text`, case-insensitive on word boundaries. */
export function bannedPhrases(text) {
  const normalized = String(text ?? '').toLowerCase().replaceAll('’', '\'');
  return BANNED_PHRASES.filter((phrase) => new RegExp(`(?<![a-z])${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z])`).test(normalized));
}

/** "4:07", "04:07.5" or "1:02:05" → seconds; null when it isn't a time. */
export function parseTimestamp(text) {
  const parts = String(text ?? '').trim().split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  const last = Number(parts.at(-1));
  if (parts.at(-1) === '' || !Number.isFinite(last) || last < 0 || last >= 60) return null;
  const whole = parts.slice(0, -1).map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (whole.some((v) => Number.isNaN(v))) return null;
  if (whole.length === 2 && whole[1] >= 60) return null;
  const minutes = whole.length === 2 ? whole[0] * 60 + whole[1] : whole[0];
  return minutes * 60 + last;
}

export function formatTimestamp(seconds) {
  const total = Math.floor(Math.max(0, seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

/** "12:05" style match length. */
export const formatDuration = (seconds) => formatTimestamp(seconds);
