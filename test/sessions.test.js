// Sessions, tilt, the drop-off rule, honest stats and the weekly playstyle review (ported from the Mac app's
// MapsAndSessionsTests, HabitTests and StoryTests). Run: npm test
import assert from 'node:assert/strict';
import test from 'node:test';
import { currentSession, dropOff, gameRows, honestValues, isBestModelOnly, sessions, sessionWarnings, slots, streakRows } from '../src/shared/sessions.js';
import { bestRolling, overallSeries } from '../src/shared/progress.js';
import { playstyleInput, playstylePrompt, reviewPlaystyle, validatePlaystyle } from '../src/main/playstyle.js';

const base = Date.UTC(2026, 10, 2, 18, 0, 0);
const at = (minutes) => new Date(base + minutes * 60_000).toISOString();
let counter = 0;
const game = (minutes, result, { duration = 600, overall = null } = {}) => ({ id: `m${counter += 1}`, playedAt: at(minutes), result, overall, duration });

test('a break of 30 minutes after a match ends starts a new session', () => {
  // Matches end 10 minutes after they start: 0→10, 25→35 (15 min break), 65→75 (30 min break: new session).
  const list = [game(0, 'win'), game(25, 'loss'), game(65, 'loss'), game(80, 'loss')];
  assert.deepEqual(sessions(list).map((s) => s.matches.length), [2, 2]);
  assert.equal(sessions(list)[1].trailingLosses, 2);
  // Without a known length the start counts as the end.
  assert.deepEqual(sessions([game(0, 'win', { duration: null }), game(29, 'win', { duration: null })]).map((s) => s.matches.length), [2]);
  assert.equal(currentSession(list, new Date(base + 100 * 60_000)).matches.length, 2); // 90 + 10 = 100: 0 min after the end
  assert.equal(currentSession(list, new Date(base + 120 * 60_000)), null);
  const where = slots(list);
  assert.deepEqual(where.get(list[3].id), { game: 2, lossesBefore: 1 });
});

test('rows by game number and after loss streaks carry the honest numbers', () => {
  const list = [game(0, 'loss'), game(12, 'loss'), game(24, 'win'), game(36, 'win'), game(200, 'win')];
  const honest = list.map((m) => ({ id: m.id, playedAt: m.playedAt, heroKeys: [], minutes: 10, deaths: 5, fightsWithFirstDeath: 2, firstDeaths: 1 }));
  const rows = gameRows(list, honest);
  assert.deepEqual(rows.map((r) => [r.label, r.group.matches]), [['1st match', 2], ['2nd match', 1], ['3rd match', 1], ['4th and later', 1]]);
  assert.equal(rows[0].stats.deathsPer10, 5);
  const streak = streakRows(list, honest);
  assert.equal(streak.onStreak.label, 'After 2+ losses in a row');
  assert.deepEqual([streak.onStreak.group.matches, streak.otherwise.group.matches], [1, 4]);
});

/** 12 sessions of 5 games; from game 4 on fewer wins. */
function dropSessions({ deathsLate = 6 } = {}) {
  const list = [];
  const honest = [];
  for (let s = 0; s < 12; s += 1) {
    for (let g = 0; g < 5; g += 1) {
      const win = g < 3 ? (s + g) % 2 === 0 : (s + g) % 4 === 0;
      const match = game(s * 1440 + g * 12, win ? 'win' : 'loss');
      list.push(match);
      honest.push({ id: match.id, playedAt: match.playedAt, heroKeys: [], minutes: 10, deaths: g < 3 ? 6 : deathsLate, fightsWithFirstDeath: 0, firstDeaths: 0 });
    }
  }
  return { list, honest };
}

test('the drop-off rule names the game where your play drops, and waits for 10 sessions', () => {
  const { list, honest } = dropSessions();
  const drop = dropOff(list, honest);
  assert.equal(drop.game, 4);
  assert.match(drop.line, /^From game 4 on you win \d+ % of matches instead of \d+ % \(12 sessions went that long\)\. Stop after game 3\.$/);
  const deaths = dropOff(...Object.values(dropSessions({ deathsLate: 9 })));
  assert.match(deaths.line, /you die 9\.0 times per 10 minutes instead of 6\.0/);
  // 9 sessions: nothing yet.
  assert.equal(dropOff(list.slice(0, 45), honest), null);
  // Warnings before the next match: 3 games into the last session, game 4 comes next.
  const sofar = list.slice(0, 58);
  const now = new Date(new Date(sofar.at(-1).playedAt).getTime() + 15 * 60_000);
  assert.ok(sessionWarnings(sofar, honest, now).some((line) => line.startsWith('This is game 4 of your session. From game 4 on')));
  assert.deepEqual(sessionWarnings(sofar, honest, new Date(now.getTime() + 3600_000)), []);
});

test('honest stats are totals over totals, and only best-model reports draw trend lines', () => {
  const values = honestValues([{ minutes: 10, deaths: 4, eliminations: 8, damage: 4000, fightsWithFirstDeath: 4, firstDeaths: 1 },
    { minutes: 20, deaths: 2, eliminations: 6, damage: 2000, fightsWithFirstDeath: 0, firstDeaths: 0 }]);
  assert.equal(values.deathsPer10, 2);
  assert.equal(values.eliminationsPerDeath, 14 / 6);
  assert.equal(values.firstDeathRate, 0.25);
  assert.ok(isBestModelOnly({ modelID: 'gemini-4-hydrogen' }));
  assert.ok(!isBestModelOnly({ modelID: 'gemini-4-hydrogen, gemini-3.8-flash' }) && !isBestModelOnly({ modelID: '' }));
  const series = overallSeries([{ playedAt: at(0), overall: 3, best: true }, { playedAt: at(10), overall: 9, best: false }, { playedAt: at(20), overall: 5, best: true },
    { playedAt: at(30), overall: 4, best: true }]);
  assert.deepEqual(bestRolling(series), [null, null, null, 4]);
});

test('the weekly playstyle review points only at listed moments of the week', async () => {
  const week = '2026-11-23T00:00:00.000Z';
  const run = (findings, deaths) => ({ status: 'completed', modelID: 'gemini-4-hydrogen', startedAt: '2026-11-24T20:00:00Z', findings, deaths, scores: [] });
  const finding = (timestamp, topRank = 0) => ({ category: 'positioning', timestamp, kind: 'mistake', confidence: 'high', impact: 4, evidence: 'In the open.', topRank, isDisputed: false });
  const matches = [
    { id: 'a', playedAt: '2026-11-24T19:00:00Z', mapKey: 'hollywood', heroKeys: ['sierra'], result: 'loss', runs: [run([finding(70, 1)], [{ timestamp: 72, cause: 'positioning', avoidable: 'yes' }])] },
    { id: 'b', playedAt: '2026-11-25T19:00:00Z', mapKey: 'busan', heroKeys: ['sierra'], result: 'win', runs: [run([finding(130)], [])] },
    { id: 'c', playedAt: '2026-11-18T19:00:00Z', heroKeys: [], result: 'win', runs: [run([finding(10)], [])] },
  ];
  const input = playstyleInput(week, matches, { title: 'T', trigger: 'When a fight starts', action: 'Let the tank go first' });
  assert.deepEqual(input.matches.map((m) => m.id), ['M1', 'M2']);
  assert.match(input.matches[0].label, /Hollywood · Sierra · Loss$/);
  assert.deepEqual(input.matches[0].moments.map((m) => m.time), [70, 72]);
  const prompt = playstylePrompt(input);
  assert.ok(prompt.includes('M1: ') && prompt.includes('  1:10 Positioning mistake: In the open.') && !prompt.includes('—'));
  const answer = { summary: 'You walk into sightlines alone.', habitRelation: 'This is what your habit fixes.', tendencies: [
    { text: 'Peeking first.', refs: [{ match: 'm1', timestamp: '1:11' }, { match: 'M9', timestamp: '1:10' }] },
    { text: 'Made up.', refs: [{ match: 'M2', timestamp: '9:00' }] },
    { text: 'Great job on Busan.', refs: [{ match: 'M2', timestamp: '2:10' }] }] };
  const kept = validatePlaystyle(answer, input);
  assert.deepEqual(kept.tendencies.map((t) => t.text), ['Peeking first.']);
  assert.deepEqual(kept.tendencies[0].refs, [{ match: 'M1', timestamp: '1:11' }]);
  assert.equal(kept.matchLabels.M2, input.matches[1].label);
  assert.throws(() => validatePlaystyle({ summary: 'x', tendencies: [{ text: 'y', refs: [] }] }, input), /didn't point at moments/);
  // One text request, no video.
  const requests = [];
  const engine = { generate: async (request) => { requests.push(request); return { result: { text: JSON.stringify(answer) }, model: 'gemini-3.8-flash' }; } };
  const review = await reviewPlaystyle(input, engine);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].parts.every((p) => p.kind !== 'video' && typeof p.text === 'string'));
  assert.equal(review.model, 'gemini-3.8-flash');
  await assert.rejects(reviewPlaystyle({ ...input, matches: input.matches.slice(0, 1) }, engine), /at least 2 analysed matches/);
});

test('the map notebook groups recurring problems and the briefing names them at hero select', async () => {
  const { notebookEntries, notebookProblems, problemDetail, briefingLines, preMatchBriefing, shortened, keeps } = await import('../src/shared/notebook.js');
  const run = (findings, deaths) => ({ status: 'completed', startedAt: '2026-11-25T20:00:00Z', modelID: 'x', findings, deaths, scores: [] });
  const finding = (timestamp, extra = {}) => ({ category: 'positioning', timestamp, kind: 'mistake', confidence: 'high', impact: 3, evidence: `Peeked main alone at ${timestamp}.`, isDisputed: false, ...extra });
  const death = (timestamp, extra = {}) => ({ timestamp, cause: 'positioning', avoidable: 'yes', confidence: 'high', killerHeroKey: 'genji', whatToDoInstead: 'Hold the left door with the tank.', ...extra });
  const matches = [
    { id: 'a', playedAt: '2026-11-20T19:00:00Z', mapKey: 'route-66', runs: [run([finding(60), finding(90, { confidence: 'low' })], [death(100)])] },
    { id: 'b', playedAt: '2026-11-22T19:00:00Z', mapKey: 'route-66', runs: [run([finding(70, { verification: 'confirmed' })], [death(200, { verification: 'confirmed', verificationNote: 'Genji from above.' })])] },
    { id: 'c', playedAt: '2026-11-23T19:00:00Z', mapKey: 'route-66', runs: [run([finding(80, { isDisputed: true })], [death(300, { cause: 'unavoidable' }), death(310, { avoidable: 'no' })])] },
    { id: 'd', playedAt: '2026-11-24T19:00:00Z', mapKey: 'hollywood', runs: [run([finding(50)], [])] },
    { id: 'e', playedAt: '2026-11-24T21:00:00Z', mapKey: 'route-66', isReference: true, runs: [run([finding(50)], [])] },
  ];
  const entries = notebookEntries('route-66', matches);
  assert.equal(entries.length, 4);
  const problems = notebookProblems(entries);
  assert.deepEqual(problems.map((p) => p.key), ['death-positioning', 'finding-positioning']);
  assert.equal(problems[0].killerKey, 'genji');
  assert.equal(problemDetail(problems[0]), 'In 2 of your matches here (2 times). Killed by Genji in 2 of them. 1 confirmed on video.');
  assert.ok(problems[0].entries[0].text.endsWith('Video check: Genji from above.'));
  assert.deepEqual(briefingLines(problems).map((l) => l.split('. Last time')[0]), ['Deaths caused by positioning, in 2 matches here (killed by Genji in 2)', 'Positioning mistakes, in 2 matches here']);
  assert.ok(!keeps('high', 'rejected') && !keeps('low', null) && keeps('medium', 'unclear'));
  assert.equal(shortened('one two three four', 9), 'one two…');
  const before = preMatchBriefing({ habit: { title: 'T', cue: 'C.' }, warnings: ['W'] });
  assert.equal(before.mapStatus, 'Your notes for the map join here at hero select.');
  assert.equal(preMatchBriefing({ heroSelectSeen: true }).mapStatus, 'Hero select is on, but the map name wasn\'t readable yet.');
  const at = preMatchBriefing({ mapKey: 'route-66', heroSelectSeen: true, problems, note: '  Take the high ground.  ' });
  assert.ok(at.mapName === 'Route 66' && at.mapLines.length === 2 && at.note === 'Take the high ground.' && at.mapStatus === null);
  assert.equal(preMatchBriefing({ mapKey: 'hollywood' }).mapStatus, 'No problem has come back in 2 of your matches on Hollywood yet.');
});
