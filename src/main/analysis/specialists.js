// The six analyzer agents and their footage (port of Specialist, AnalysisMode, TimelineMerger, ClipPlanner,
// VideoPartLimit and ClipGuard). Fights fill the footage budget in priority order; every death gets its clip.
import { HEROES } from '../../shared/catalog.js';
import { parseTimestamp } from '../../shared/rubric.js';
import { AUDIO_TOKENS_PER_SECOND, TOKENS_PER_FRAME } from '../gemini/request.js';

export const SPECIALISTS = {
  aim: { title: 'Aim', categories: ['aim'], footage: { kind: 'fightClips', fps: 5 },
    brief: 'Judge crosshair placement before contact, tracking and flicks during contact, and shot discipline.' },
  movement: { title: 'Movement', categories: ['movement'], footage: { kind: 'fightClips', fps: 5 },
    brief: 'Judge duel movement, cover-to-cover travel, use of mobility abilities and rotation paths.' },
  positioning: { title: 'Positioning', categories: ['positioning', 'objectivePlay'], footage: { kind: 'fullMatch', fps: 1 },
    brief: 'Judge where the player stands relative to cover, high ground, enemy sightlines, team spacing and healer line of sight, especially 3–10 s before each death. '
      + 'Also judge objective play: being on or near the objective when it matters, contesting overtime, and not staggering onto the point alone.' },
  decisionMaking: { title: 'Decision-making', categories: ['engagement', 'targetPriority', 'cooldowns', 'ultEconomy', 'gameSense'], footage: { kind: 'fullMatch', fps: 1 },
    brief: 'Judge fight timing (numbers, staggering, disengaging), target or resource priority, cooldown discipline, ultimate economy and awareness of audible and visible threats, '
      + 'including hero choice: whether the player swaps or adjusts when the same matchup keeps losing.' },
  deathReview: { title: 'Death review', categories: ['deathQuality'], footage: { kind: 'deathClips', fps: 3 },
    brief: 'Review every one of the player\'s deaths, starting about 10 s before the death frame, and classify it with the per-death fields of the rubric.' },
  heroMechanics: { title: 'Hero mechanics', categories: ['heroMechanics'], footage: { kind: 'fightClips', fps: 5 },
    brief: 'Judge use of the hero kit against the hero checklist below. Without a checklist for a played hero, mark the category not assessable.' },
};

/** Lean mode groups specialists so a match costs fewer free requests; full mode runs one call each. */
export const MODES = {
  lean: [['aim', 'movement', 'heroMechanics'], ['positioning', 'decisionMaking'], ['deathReview']],
  full: [['aim'], ['movement'], ['positioning'], ['decisionMaking'], ['deathReview'], ['heroMechanics']],
};

export const requestsNeeded = (mode) => MODES[mode].length + 2;

export const CLIPS = {
  fightPreRoll: 5, maxFightCoverage: 45, fightPostRoll: 2, deathPreRoll: 12, deathPostRoll: 2,
  /** Input tokens for one request's footage: about 170k per request, less the prompt. */
  footageBudget: 160_000,
  /** Death clips get fewer frames per second rather than being dropped when they don't fit. */
  minimumDeathFPS: 1,
};

/**
 * How many clips of the uploaded video one request may hold. Gemini's docs say 10 videos per request, but
 * gemini-3.5-flash-lite took 12 clips of one upload and read each correctly (tested on the Mac, 2026-11-27).
 * If Gemini refuses, the limit drops to 10 and stays there (GeminiState remembers it).
 */
export const VIDEO_PARTS = { tested: 30, documented: 10 };

/** Whether Gemini's refusal (a 400) is about the number of videos in the request. */
export function isVideoPartRefusal(message) {
  const text = String(message ?? '').toLowerCase();
  return text.includes('video') && ['too many', 'maximum', 'at most', 'exceed', 'limit', 'more than'].some((w) => text.includes(w));
}

const clipContains = (clip, time, tolerance = 2) => time >= clip.start - tolerance && time <= clip.end + tolerance;

// ---------- Deaths: the scout's and the HUD's ----------

/** The kill cam banner appears about this long after the death itself. */
export const DEATH_SCREEN_DELAY = 6;
export const MERGE_WINDOW = 4;

const exactHero = (name) => {
  const fold = (value) => String(value).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return HEROES.find((h) => fold(h.name) === fold(name)) ?? null;
};

/**
 * Your deaths as the HUD read them on this PC (stored "ocr" events): death screens moved back to the moment of
 * death, with the killer's hero when the banner named one, and kill-feed deaths that no death screen explains.
 */
export function hudDeaths(events = []) {
  const ocr = events.filter((e) => e.source === 'ocr');
  const deaths = ocr.filter((e) => e.kind === 'deathScreen').map((e) => {
    const name = String(e.payload ?? '').replace(/^killed by /, '');
    return { time: Math.max(0, e.timestamp - DEATH_SCREEN_DELAY), killerHero: (name && exactHero(name)?.name) || null, source: 'hud' };
  });
  for (const feed of ocr.filter((e) => e.kind === 'ownDeath')) {
    if (!deaths.some((d) => Math.abs(d.time - feed.timestamp) <= 8)) deaths.push({ time: feed.timestamp, killerHero: null, source: 'hud' });
  }
  return deaths.sort((a, b) => a.time - b.time);
}

/**
 * Adds the deaths the HUD saw to the scout's timeline, so every death gets reviewed: a HUD death with no scout
 * death within 4 s was missed by the scout and is added; one with a scout death nearby confirms it.
 */
export function mergeTimeline(scout, hud = []) {
  const deaths = scout.deaths.map((death) => ({ ...death, source: hud.some((h) => Math.abs(h.time - death.time) <= MERGE_WINDOW) ? 'both' : 'scout' }));
  for (const death of hud) {
    if (scout.deaths.some((d) => Math.abs(d.time - death.time) <= MERGE_WINDOW)) continue;
    if (deaths.some((d) => d.source === 'hud' && Math.abs(d.time - death.time) <= MERGE_WINDOW)) continue;
    deaths.push({ time: death.time, killerHero: death.killerHero ?? null, source: 'hud' });
  }
  return { ...scout, deaths: deaths.sort((a, b) => a.time - b.time) };
}

/** The side of the earliest death within the fight (2 s of slack either side); a tie goes to your own death. */
export function firstDeathSide(start, end, own = [], ally = [], enemy = []) {
  const inside = (t) => t >= start - 2 && t <= end + 2;
  const candidates = [...own.filter(inside).map((t) => [t, 'you']), ...ally.filter(inside).map((t) => [t, 'ally']), ...enemy.filter(inside).map((t) => [t, 'enemy'])];
  candidates.sort((a, b) => a[0] - b[0] || (a[1] === 'you' ? -1 : b[1] === 'you' ? 1 : 0));
  return candidates[0]?.[1] ?? null;
}

// ---------- Clips ----------

/** Estimated input tokens of clips (frames at their rate plus audio). */
export const clipTokens = (clips) => clips.reduce((sum, c) => sum + (c.end - c.start) * (c.fps * TOKENS_PER_FRAME + AUDIO_TOKENS_PER_SECOND), 0);

/** Clips sorted by start, with overlapping or touching ones joined. */
export function mergeClips(clips) {
  const result = [];
  for (const clip of [...clips].sort((a, b) => a.start - b.start)) {
    const last = result.at(-1);
    if (last && clip.start <= last.end + 0.5) result[result.length - 1] = { ...last, end: Math.max(last.end, clip.end) };
    else result.push({ ...clip });
  }
  return result;
}

/** The order fights are added in: where you died first, then where you died, then by kills, then the rest. */
function fightPriority(fight, deaths, team) {
  const died = deaths.some((t) => t >= fight.start - 2 && t <= fight.end + 2);
  const known = team.ally.length || team.enemy.length;
  const first = known && firstDeathSide(fight.start, fight.end, deaths, team.ally, team.enemy) === 'you';
  return [first ? 0 : died ? 1 : 2, -(fight.killsFor + fight.killsAgainst), -(fight.end - fight.start)];
}

const compareTuples = (a, b) => {
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

/**
 * Clips for a footage type; null means the whole match. Fights run from 5 s before to the end (at most 45 s) and
 * are added in priority order until the next would go over the footage budget or the clip limit. Every death
 * gets a clip from 12 s before to 2 s after: neighbours share one past the clip limit, and over the budget the
 * frame rate goes down (never below 1 fps). Nothing is dropped.
 */
export function planClips(footage, timeline, duration, { team = { ally: [], enemy: [] }, maxParts = VIDEO_PARTS.tested } = {}) {
  if (footage.kind === 'fullMatch') return null;
  if (footage.kind === 'fightClips') {
    const deaths = timeline.deaths.map((d) => d.time);
    const ordered = [...timeline.fights].sort((a, b) => compareTuples(fightPriority(a, deaths, team), fightPriority(b, deaths, team)));
    let chosen = [];
    for (const fight of ordered) {
      const start = Math.max(0, fight.start - CLIPS.fightPreRoll);
      const end = Math.min(duration, fight.end + CLIPS.fightPostRoll, fight.start + CLIPS.maxFightCoverage);
      if (end <= start) continue;
      const candidate = mergeClips([...chosen, { label: 'fight', start, end, fps: footage.fps }]);
      if (candidate.length > maxParts || clipTokens(candidate) > CLIPS.footageBudget) break;
      chosen = candidate;
    }
    return chosen;
  }
  let clips = mergeClips(timeline.deaths.map((death) => ({
    label: 'death', start: Math.max(0, death.time - CLIPS.deathPreRoll), end: Math.min(duration, death.time + CLIPS.deathPostRoll), fps: footage.fps,
  })).filter((c) => c.end > c.start));
  while (clips.length > Math.max(1, maxParts)) {
    let index = 0;
    for (let i = 1; i < clips.length - 1; i += 1) if (clips[i + 1].start - clips[i].end < clips[index + 1].start - clips[index].end) index = i;
    clips.splice(index, 2, { ...clips[index], end: clips[index + 1].end });
  }
  let rate = footage.fps;
  while (clipTokens(clips.map((c) => ({ ...c, fps: rate }))) > CLIPS.footageBudget && rate > CLIPS.minimumDeathFPS) {
    rate = Math.max(CLIPS.minimumDeathFPS, rate - 0.5);
  }
  return clips.map((c) => ({ ...c, fps: rate }));
}

export const clipsUnsupported = (footage, clips) => footage.kind !== 'fullMatch' && !(clips?.length);

/** A specialist that only saw clips can't report moments outside them. */
export function restrictToClips(report, clips) {
  const inside = (timestamp) => {
    const time = parseTimestamp(timestamp);
    return time == null || clips.some((clip) => clipContains(clip, time));
  };
  const issues = [];
  return {
    report: {
      ...report,
      findings: report.findings.filter((finding) => {
        const keep = inside(finding.timestamp);
        if (!keep) issues.push({ severity: 'corrected', message: `${finding.category} finding at ${finding.timestamp} dropped: outside the clips this specialist saw.` });
        return keep;
      }),
      categories: report.categories.map((c) => ({ ...c, evidence: c.evidence.filter(inside) })),
      deaths: report.deaths.filter((d) => inside(d.timestamp)),
      habitChecks: (report.habitChecks ?? []).filter((c) => inside(c.timestamp)),
    },
    issues,
  };
}
