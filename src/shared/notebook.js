// What your reports found on one map, the problems that come back there, and the briefing before a live match
// (port of MapNotebook and PreMatchBriefing). ClimbCoach has no positions, only video and text, so "recurring" means
// the same kind of problem on that map, not the same spot; the coach's own words in each example often name the
// spot. Worked out on this PC.
import { gameMap, heroKeyFor, heroName } from './catalog.js';
import { deathsOf, findingsOf, latestCompletedRun } from './match.js';
import { categoryName } from './rubric.js';

/** A problem counts as recurring when it shows up in this many of your matches on the map. */
export const NOTEBOOK = { minimumMatches: 2, top: 3, categories: ['positioning', 'objectivePlay'], noteLimit: 240 };

export const kindKey = (kind) => (kind.death ? `death-${kind.death}` : `finding-${kind.finding}`);
export const kindTitle = (kind) => (kind.death ? (kind.death === 'cooldown' ? 'Deaths caused by cooldown use' : `Deaths caused by ${kind.death}`) : `${categoryName(kind.finding)} mistakes`);

/** Kept in the notebook: not disputed by you, not rejected on video, not low confidence. */
export const keeps = (confidence, verification, disputed = false) => !disputed && confidence !== 'low' && verification !== 'rejected';
/** Deaths that weren't your fault don't go in the notebook. */
export const keepsDeath = (cause, avoidable) => cause !== 'unavoidable' && avoidable !== 'no';

/** The notebook for one map from your own matches there (the newest report of each). */
export function notebookEntries(mapKey, matches) {
  return matches.filter((m) => !m.isReference && m.mapKey === mapKey).flatMap((match) => {
    const run = latestCompletedRun(match);
    if (!run) return [];
    const findings = findingsOf(run).filter((f) => f.kind === 'mistake' && NOTEBOOK.categories.includes(f.category) && keeps(f.confidence, f.verification, f.isDisputed))
      .map((f) => ({ matchID: match.id, playedAt: match.playedAt, timestamp: f.timestamp, kind: { finding: f.category }, killerKey: null, text: f.evidence, confirmed: f.verification === 'confirmed' }));
    const deaths = deathsOf(run).filter((d) => keepsDeath(d.cause ?? 'unknown', d.avoidable ?? 'unclear') && keeps(d.confidence ?? 'low', d.verification))
      .map((d) => ({ matchID: match.id, playedAt: match.playedAt, timestamp: d.timestamp, kind: { death: d.cause ?? 'unknown' }, killerKey: d.killerHeroKey ? heroKeyFor(d.killerHeroKey) : null,
        text: d.whatToDoInstead + (d.verificationNote ? ` Video check: ${d.verificationNote}` : ''), confirmed: d.verification === 'confirmed' }));
    return [...findings, ...deaths];
  });
}

/** The recurring problems, most matches first, at most 3. */
export function notebookProblems(entries) {
  const groups = new Map();
  for (const entry of entries.filter((e) => !(e.kind.death === 'unknown'))) {
    const key = kindKey(entry.kind);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const time = (d) => new Date(d).getTime();
  const problems = [...groups].map(([key, list]) => {
    const matches = new Set(list.map((e) => e.matchID)).size;
    if (matches < NOTEBOOK.minimumMatches) return null;
    const killers = new Map();
    for (const e of list.filter((x) => x.killerKey)) killers.set(e.killerKey, new Set([...(killers.get(e.killerKey) ?? []), e.matchID]));
    const killer = [...killers].map(([k, set]) => [k, set.size]).filter(([, n]) => n >= NOTEBOOK.minimumMatches)
      .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))[0] ?? null;
    const sorted = [...list].sort((a, b) => (time(b.playedAt) - time(a.playedAt)) || (b.timestamp - a.timestamp));
    return { key, kind: list[0].kind, entries: sorted, matches, killerKey: killer?.[0] ?? null, killerMatches: killer?.[1] ?? 0 };
  }).filter(Boolean);
  return problems.sort((a, b) => (b.matches - a.matches) || (b.entries.length - a.entries.length)
    || (time(b.entries[0].playedAt) - time(a.entries[0].playedAt)) || (a.key < b.key ? -1 : 1)).slice(0, NOTEBOOK.top);
}

export function problemDetail(problem) {
  let text = `In ${problem.matches} of your matches here (${problem.entries.length === 1 ? '1 time' : `${problem.entries.length} times`}).`;
  if (problem.killerKey) text += ` Killed by ${heroName(problem.killerKey)} in ${problem.killerMatches} of them.`;
  const confirmed = problem.entries.filter((e) => e.confirmed).length;
  if (confirmed) text += ` ${confirmed} confirmed on video.`;
  return text;
}

/** Cut at a word, with "…". */
export function shortened(text, limit) {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const end = cut.lastIndexOf(' ');
  return `${(end > 0 ? cut.slice(0, end) : cut).replace(/[\s\p{P}]+$/u, '')}…`;
}

/** One line per problem for the briefing before a match on the map. */
export function briefingLines(problems, limit = 140) {
  return problems.map((p) => {
    let line = `${kindTitle(p.kind)}, in ${p.matches} matches here`;
    if (p.killerKey) line += ` (killed by ${heroName(p.killerKey)} in ${p.killerMatches})`;
    const latest = p.entries[0]?.text?.trim();
    return latest ? `${line}. Last time: ${shortened(latest, limit)}` : `${line}.`;
  });
}

/**
 * What the recording panel shows while a live match records, in the ClimbCoach window only (never in the game, no
 * notification): the habit cue and the session warning from the moment you click Record, then the map's recurring
 * problems and your own note once hero select names the map.
 */
export function preMatchBriefing({ habit = null, warnings = [], mapKey = null, heroSelectSeen = false, problems = [], note = '' }) {
  const mapName = mapKey ? gameMap(mapKey)?.name ?? mapKey : null;
  const trimmed = String(note ?? '').trim();
  const mapLines = mapKey ? briefingLines(problems) : [];
  const shownNote = !mapKey || !trimmed ? null : shortened(trimmed, NOTEBOOK.noteLimit);
  let mapStatus = null;
  if (!mapName) mapStatus = heroSelectSeen ? 'Hero select is on, but the map name wasn\'t readable yet.' : 'Your notes for the map join here at hero select.';
  else if (!mapLines.length && !shownNote) mapStatus = `No problem has come back in ${NOTEBOOK.minimumMatches} of your matches on ${mapName} yet.`;
  return { habitTitle: habit?.title ?? null, cue: habit?.cue ?? null, warnings, mapName, mapLines, note: shownNote, mapStatus };
}
