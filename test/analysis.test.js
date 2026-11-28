// Tests of the analysis upgrade (every death, fight clips, the head coach's video checks, match story, swap coach),
// ported from the Mac app's CoverageTests, VerificationTests, AnalysisPipelineTests and StoryTests. Run: npm test
import assert from 'node:assert/strict';
import test from 'node:test';
import { CATEGORIES, formatTimestamp } from '../src/shared/rubric.js';
import { clipTokens, CLIPS, clipsUnsupported, hudDeaths, isVideoPartRefusal, mergeTimeline, planClips } from '../src/main/analysis/specialists.js';
import { planVerification, verificationParts, VERIFY } from '../src/main/analysis/verification.js';
import { ReportValidator } from '../src/main/analysis/validator.js';
import { localFacts, storyNumbers, storyPromptText, swapPromptText, validateStory, validateSwap } from '../src/main/analysis/story.js';
import { scoutEnemies, scoutSchema, scoutSwaps } from '../src/main/analysis/schemas.js';
import * as prompts from '../src/main/analysis/prompts.js';

const mistake = (timestamp, { impact = 3, confidence = 'high', category = 'positioning' } = {}) =>
  ({ category, timestamp, kind: 'mistake', evidence: 'In the open.', confidence, impact, fix: 'Use cover.' });
const death = (timestamp, avoidable = 'yes') =>
  ({ timestamp, cause: 'positioning', avoidable, firstDeathOfFight: true, killerHero: null, whatToDoInstead: 'Stay behind the tank.', confidence: 'high' });
const scores = CATEGORIES.map((category) => ({ category, score: 3, confidence: 'high', rationale: 'Matches the 3–4 anchor.', evidence: ['1:00', '2:00'] }));
const verdict = ({ summary = 'You lost the fight at 1:00 by peeking first.', top = [0], checks = [], rulings = [] } = {}) =>
  ({ summary, topMistakes: top, strengths: [], drill: { title: 'Cover first', steps: ['Peek from cover.'] }, contradictions: [], verifications: checks, pairRulings: rulings });

// ---------- Every death reviewed ----------

test('deaths only the HUD saw are added to the scout timeline', () => {
  const scout = { fights: [], deaths: [{ time: 100, killerHero: 'Genji' }, { time: 200, killerHero: null }], eliminations: [], result: 'loss' };
  const hud = [{ time: 102, killerHero: null }, { time: 300, killerHero: 'Ana' }, { time: 302, killerHero: null }];
  const merged = mergeTimeline(scout, hud);
  assert.deepEqual(merged.deaths.map((d) => d.time), [100, 200, 300]);
  assert.deepEqual(merged.deaths.map((d) => d.source), ['both', 'scout', 'hud']);
  assert.equal(merged.deaths[0].killerHero, 'Genji');
  assert.equal(merged.deaths[2].killerHero, 'Ana');
  assert.deepEqual(mergeTimeline(scout, []).deaths.map((d) => d.source), ['scout', 'scout']);
  // Death screens come about 6 s after the death; kill-feed deaths no death screen explains are added.
  const events = [{ source: 'ocr', kind: 'deathScreen', timestamp: 78, payload: 'killed by GENJI' },
    { source: 'ocr', kind: 'ownDeath', timestamp: 74, payload: 'killed by xX' }, { source: 'ocr', kind: 'ownDeath', timestamp: 300, payload: null },
    { source: 'gemini', kind: 'ownDeath', timestamp: 500, payload: null }];
  assert.deepEqual(hudDeaths(events), [{ time: 72, killerHero: 'Genji', source: 'hud' }, { time: 300, killerHero: null, source: 'hud' }]);
  const prompt = prompts.specialists(['deathReview'], { inGameName: '', role: 'damage', heroKeys: [], hasAudio: true, duration: 600 }, null, [],
    { fights: [], deaths: [{ time: 72, killerHero: 'Genji', source: 'both' }, { time: 300, killerHero: null, source: 'hud' }] });
  assert.ok(prompt.includes('1:12 by Genji, 5:00 (seen only by the HUD: kill feed or death screen).'));
});

test('the scout names enemy heroes and swaps, roster heroes only, inside the video', () => {
  const answer = { enemyHeroes: [{ timestamp: '1:10', heroes: ['Genji', 'Ana', 'Genji', 'Not A Hero'] }, { timestamp: '0:40', heroes: ['Reinhardt'] },
    { timestamp: '99:00', heroes: ['Ana'] }, { timestamp: '2:00', heroes: ['Unknown'] }],
  mySwaps: [{ timestamp: '0:05', hero: 'Sierra' }, { timestamp: '3:00', hero: 'Sierra' }, { timestamp: '6:30', hero: 'Soldier: 76' }, { timestamp: '7:00', hero: 'Nobody' }] };
  assert.deepEqual(scoutEnemies(answer, 600), [{ time: 40, heroKeys: ['reinhardt'] }, { time: 70, heroKeys: ['genji', 'ana'] }]);
  assert.deepEqual(scoutSwaps(answer, 600), [{ time: 5, heroKey: 'sierra' }, { time: 390, heroKey: 'soldier-76' }]);
  assert.deepEqual(scoutEnemies({}, 600), []);
  const prompt = prompts.scout({ inGameName: '', role: 'damage', heroKeys: [], hasAudio: true, duration: 600 }, []);
  assert.ok(prompt.includes('enemyHeroes:') && prompt.includes('mySwaps:') && prompt.includes('An empty list is better than a wrong hero.'));
  assert.ok(!prompt.includes('—'));
  assert.ok(scoutSchema(false).required.includes('enemyHeroes') && scoutSchema(false).required.includes('mySwaps'));
  assert.ok(isVideoPartRefusal('Too many video parts in the request: at most 10 are allowed.'));
  assert.ok(!isVideoPartRefusal('Invalid argument.'));
});

// ---------- Clips ----------

const timeline = {
  fights: Array.from({ length: 9 }, (_, i) => ({ start: i * 60 + 30, end: i * 60 + 80, outcome: 'lost', killsFor: i, killsAgainst: 1 })),
  deaths: Array.from({ length: 14 }, (_, i) => ({ time: i * 40 + 5, killerHero: null })),
};

test('fight clips fill the budget in priority order', () => {
  const clips = planClips({ kind: 'fightClips', fps: 5 }, timeline, 600, { maxParts: 30 });
  // Each fight clip is 50 s at 5 fps (~26.6k tokens): 6 fit the 160k footage budget.
  assert.equal(clips.length, 6);
  assert.ok(clipTokens(clips) <= CLIPS.footageBudget);
  assert.deepEqual(clips.map((c) => c.start), clips.map((c) => c.start).sort((a, b) => a - b));
  assert.ok(clips.every((c) => c.end - c.start <= CLIPS.fightPreRoll + CLIPS.maxFightCoverage && c.end <= 600));
  assert.equal(clips[0].start, 205);
  // You die first in the first fight; in the others an enemy dies first.
  const team = { ally: [], enemy: [60, ...Array.from({ length: 8 }, (_, i) => (i + 1) * 60 + 31)] };
  const first = planClips({ kind: 'fightClips', fps: 5 }, timeline, 600, { team, maxParts: 30 });
  assert.equal(first[0].start, 25);
  const few = planClips({ kind: 'fightClips', fps: 5 }, timeline, 600, { team, maxParts: 2 });
  assert.ok(few.length === 2 && few[0].start === 25);
  assert.ok(clipsUnsupported({ kind: 'fightClips', fps: 5 }, planClips({ kind: 'fightClips', fps: 5 }, { fights: [], deaths: [] }, 600)));
  assert.ok(!clipsUnsupported({ kind: 'fullMatch', fps: 1 }, null));
});

test('every death gets a clip, sharing or slowing down instead of dropping', () => {
  const clips = planClips({ kind: 'deathClips', fps: 3 }, timeline, 600, { maxParts: 30 });
  assert.equal(clips.length, 14);
  assert.deepEqual([clips[0].start, clips[0].end, clips[1].start, clips[1].end], [0, 7, 33, 47]);
  assert.ok(clips.every((c) => c.fps === 3));
  const ten = planClips({ kind: 'deathClips', fps: 3 }, timeline, 600, { maxParts: 10 });
  assert.equal(ten.length, 10);
  assert.ok(timeline.deaths.every((d) => ten.some((c) => c.start <= d.time && c.end >= d.time)));
  const many = { fights: [], deaths: Array.from({ length: 60 }, (_, i) => ({ time: i * 30 + 15, killerHero: null })) };
  const slow = planClips({ kind: 'deathClips', fps: 3 }, many, 1800, { maxParts: 60 });
  assert.equal(slow.length, 60);
  assert.equal(slow[0].fps, 1.5);
  assert.ok(clipTokens(slow) <= CLIPS.footageBudget);
  const close = { fights: [], deaths: [{ time: 100 }, { time: 105 }] };
  assert.deepEqual(planClips({ kind: 'deathClips', fps: 3 }, close, 600).map((c) => [c.start, c.end]), [[88, 107]]);
});

// ---------- The head coach's video checks ----------

test('the head coach checks the costliest mistakes, every death and close pairs', () => {
  const findings = [...Array.from({ length: 10 }, (_, i) => mistake(`${i + 1}:00`, { impact: i < 9 ? 1 + (i % 5) : 5 })),
    mistake('0:30', { impact: 5, confidence: 'low' }), mistake('2:01', { impact: 2, category: 'aim' })];
  const groupOf = [...Array(11).fill(0), 1];
  const plan = planVerification({ findings, groupOf, deaths: [death('4:10'), death('8:20', 'no')], duration: 720, maxParts: 30 });
  assert.equal(plan.findings.length, VERIFY.maxMistakes);
  assert.ok(!plan.findings.includes(10));
  assert.deepEqual(plan.deaths, [0, 1]);
  assert.deepEqual(plan.pairs, [{ id: 'P1', first: 1, second: 11 }]);
  assert.ok(plan.clips.every((c) => c.clip.fps === VERIFY.fps));
  assert.ok(plan.clips.some((c) => c.line.includes('D0 death at 4:10')));
  assert.ok(plan.clips.some((c) => c.line.includes('P1 F1 and F11 (different specialists)')));
  assert.ok(plan.wholeMatchFPS != null && plan.onWholeMatch.length === 0);

  const four = [mistake('1:00'), mistake('1:04'), mistake('3:00'), mistake('5:00')];
  const shared = planVerification({ findings: four, groupOf: [0, 0, 0, 0], deaths: [], duration: 600, maxParts: 30 });
  assert.deepEqual(shared.clips.map((c) => [c.clip.start, c.clip.end]), [[55, 69], [175, 185], [295, 305]]);
  assert.equal(shared.clips[0].line, 'Clip (0:55 to 1:09): F0 Positioning mistake at 1:00; F1 Positioning mistake at 1:04');
  const two = planVerification({ findings: four, groupOf: [0, 0, 0, 0], deaths: [], duration: 600, maxParts: 3 });
  assert.equal(two.clips.length, 2);
  assert.deepEqual(two.findings, [0, 1, 2, 3]);
});

test('too much footage lowers the frame rate, then uses the whole match', () => {
  const deaths = Array.from({ length: 40 }, (_, i) => death(formatTimestamp(i * 30 + 20)));
  assert.equal(planVerification({ findings: [], groupOf: [], deaths: deaths.slice(0, 30), duration: 1300, maxParts: 60 }).clips[0].clip.fps, 5);
  const plan = planVerification({ findings: [], groupOf: [], deaths, duration: 1300, maxParts: 60 });
  assert.ok(plan.clips[0].clip.fps < 5 && plan.deaths.length === 40);
  const many = Array.from({ length: 120 }, (_, i) => death(formatTimestamp(i * 25 + 10)));
  const spill = planVerification({ findings: [], groupOf: [], deaths: many, duration: 3100, maxParts: 200 });
  assert.equal(spill.clips[0].clip.fps, VERIFY.minimumFPS);
  assert.ok(spill.onWholeMatch.length > 0 && spill.wholeMatchFPS != null && spill.deaths.length === 120);
  const parts = verificationParts(spill, 'u', 'video/mp4');
  assert.ok(parts.some((p) => p.kind === 'video' && p.start == null && p.end == null));
  // A recording that wasn't cut: the whole-match part covers only the match.
  assert.ok(verificationParts(spill, 'u', 'video/mp4', { start: 30, end: 900 }).some((p) => p.kind === 'video' && p.start === 30 && p.end === 900));
  const none = planVerification({ findings: [mistake('1:00', { confidence: 'low' })], groupOf: [0], deaths: [], duration: 600 });
  assert.ok(!none.findings.length && !none.deaths.length && !none.pairs.length);
});

test('the validator needs a verdict for every checked item and keeps only what the video supports', () => {
  const merged = { categories: scores, findings: [mistake('1:00', { impact: 5 }), mistake('2:00', { impact: 4 }), mistake('3:00', { impact: 3 })], deaths: [death('1:02'), death('4:00')] };
  const plan = planVerification({ findings: merged.findings, groupOf: [0, 0, 0], deaths: merged.deaths, duration: 600 });
  const validator = new ReportValidator({ videoDuration: 600, role: 'damage', plan });
  const missing = validator.validate(merged, verdict({ checks: [{ id: 'F0', verdict: 'confirmed', saw: 'x' }] })).issues;
  assert.ok(missing.some((i) => i.severity === 'fatal' && i.message.includes('No video verdict for F1, F2, D0, D1')));
  const checks = [{ id: 'F0', verdict: 'rejected', saw: 'Behind the wall.' }, { id: 'f1', verdict: 'unclear', saw: 'Smoke.' },
    { id: 'F2', verdict: 'confirmed', saw: 'In the open.' }, { id: 'D0', verdict: 'confirmed', saw: 'Dies to Genji.' }, { id: 'D1', verdict: 'rejected', saw: 'Alive.' }];
  const { report, issues } = validator.validate(merged, verdict({ summary: 'You lost the fight at 3:00.', top: [0, 1, 2], checks }));
  assert.ok(!issues.some((i) => i.severity === 'fatal'));
  assert.deepEqual(report.findings.map((f) => f.timestamp), ['2:00', '3:00']);
  assert.ok(report.findings[0].confidence === 'low' && report.findings[0].check.verdict === 'unclear');
  assert.deepEqual(report.findings[1].check, { verdict: 'confirmed', saw: 'In the open.' });
  assert.deepEqual(report.topMistakes, [1]);
  assert.deepEqual(report.deaths.map((d) => d.timestamp), ['1:02']);
  assert.ok(issues.some((i) => i.message.includes('rejected on video (Behind the wall.)')));
  assert.ok(issues.some((i) => i.message.includes('Death review at "4:00" dropped: rejected on video (Alive.)')));
});

test('pair rulings drop the finding the video doesn\'t support', () => {
  const merged = { categories: scores, findings: [mistake('2:00'), mistake('2:01', { category: 'aim' })], deaths: [] };
  const plan = planVerification({ findings: merged.findings, groupOf: [0, 1], deaths: [], duration: 600 });
  const validator = new ReportValidator({ videoDuration: 600, role: 'damage', plan });
  const checks = [{ id: 'F0', verdict: 'confirmed', saw: 'x' }, { id: 'F1', verdict: 'confirmed', saw: 'y' }];
  const ruled = validator.validate(merged, verdict({ summary: 'Fight at 2:00.', top: [], checks, rulings: [{ pair: 'P1', supported: 'F1', reason: 'The crosshair is on the Ana.' }] }));
  assert.deepEqual(ruled.report.findings.map((f) => f.category), ['aim']);
  assert.ok(ruled.issues.some((i) => i.message.includes('the video supports F1 instead')));
  assert.ok(validator.validate(merged, verdict({ summary: 'Fight at 2:00.', top: [], checks })).issues.some((i) => i.severity === 'fatal' && i.message.includes('No ruling for the pairs P1')));
  assert.equal(validator.validate(merged, verdict({ summary: 'Fight at 2:00.', top: [], checks, rulings: [{ pair: 'P1', supported: 'both', reason: 'No conflict.' }] })).report.findings.length, 2);
});

test('evidence must be 5 s apart, and the summary may only cite kept moments', () => {
  const plain = new ReportValidator({ videoDuration: 600, role: 'damage' });
  const close = { category: 'aim', score: 4, confidence: 'high', rationale: 'r', evidence: ['1:00', '1:03'] };
  const apart = { category: 'movement', score: 4, confidence: 'high', rationale: 'r', evidence: ['1:00', '1:05'] };
  const { report, issues } = plain.validate({ categories: [close, apart], findings: [], deaths: [] }, verdict({ summary: 'No times.', top: [] }));
  assert.equal(report.categories.find((c) => c.category === 'aim').score, null);
  assert.equal(report.categories.find((c) => c.category === 'movement').score, 4);
  assert.ok(issues.some((i) => i.message.includes('fewer than 2 evidence timestamps at least 5 s apart')));
  assert.equal(plain.independentCount(['1:00', '1:04', '1:08', '2:00']), 3);
  const merged = { categories: scores, findings: [mistake('1:00')], deaths: [death('4:00')], habitChecks: [{ timestamp: '6:00', done: false, evidence: 'Peeked.' }] };
  assert.ok(!plain.validate(merged, verdict({ summary: 'At 1:01 and 3:59 you peeked first; at 6:00 again.' })).issues.some((i) => i.severity === 'fatal'));
  assert.ok(plain.validate(merged, verdict({ summary: 'At 1:01 you peeked, and at 2:30 you chased a kill.' })).issues.some((i) => i.severity === 'fatal' && i.message.includes('The summary cites 2:30')));
  assert.deepEqual(plain.uncitedTimes('Scores 3–4 at 10:15 and 1:02:05.', []), ['10:15']);
});

// ---------- Match story and swap coach ----------

const storyTimeline = {
  fights: [{ start: 60, end: 90, outcome: 'lost', killsFor: 1, killsAgainst: 3 }, { start: 150, end: 180, outcome: 'won', killsFor: 4, killsAgainst: 1 },
    { start: 240, end: 270, outcome: 'lost', killsFor: 0, killsAgainst: 4 }, { start: 330, end: 360, outcome: 'lost', killsFor: 2, killsAgainst: 3 }],
  deaths: [{ time: 70, killerHero: 'Genji' }, { time: 250, killerHero: 'Genji' }, { time: 340, killerHero: 'Ana' }],
};
const team = { ally: [80, 160], enemy: [75, 155, 260, 335] };

test('the match story quotes only numbers worked out on this PC', () => {
  const facts = localFacts(storyTimeline, team);
  assert.deepEqual(facts.map((f) => f.text), ['Your team won 1 of 4 fights and lost 3 of 4.', 'You died in 3 of 4 fights (75 %).',
    'You died first in 2 of 4 fights where someone died (50 %).', 'You died 3 times.']);
  assert.deepEqual(localFacts(storyTimeline).map((f) => f.id), ['N1', 'N2', 'N3']);
  const text = storyPromptText(storyTimeline, facts);
  assert.ok(text.includes('Fights (numbered):\n1. 1:00 to 1:30 (lost, kills 1 for and 3 against)'));
  assert.ok(text.includes('N3: You died first in 2 of 4 fights where someone died (50 %).'));
  const story = {
    fights: [{ fight: 1, outcome: 'lost', myPart: 'You peeked first.', decidingMoment: '1:10' }, { fight: 2, outcome: 'won', myPart: 'You held the corner.', decidingMoment: '4:00' },
      { fight: 9, outcome: 'lost', myPart: 'No such fight.', decidingMoment: '1:00' }, { fight: 1, outcome: 'lost', myPart: 'Twice.', decidingMoment: '1:12' }],
    patterns: [{ text: 'You died first in 2 of 4 fights where someone died (50 %).', factIds: ['N3', 'N99'] }, { text: 'You died first in 5 of 7 fights.', factIds: ['N3'] },
      { text: 'Your team lost 3 of 4 fights.', factIds: ['N1'] }, { text: 'Most of your deaths came to Genji.', factIds: [] }],
  };
  const issues = [];
  const kept = validateStory(story, { timeline: storyTimeline, facts, duration: 600 }, issues);
  assert.deepEqual(kept.fights.map((f) => f.fight), [1]);
  assert.deepEqual(kept.patterns.map((p) => p.text), ['You died first in 2 of 4 fights where someone died (50 %).', 'Your team lost 3 of 4 fights.', 'Most of your deaths came to Genji.']);
  assert.deepEqual(kept.patterns[0].factIds, ['N3']);
  assert.ok(issues.some((i) => i.message.includes('5 of 7 isn\'t one of the local numbers')));
  assert.ok(issues.some((i) => i.message.includes('outside the fight')));
  assert.deepEqual(storyNumbers('57% and 4 of 7 and 12 %'), ['57 %', '4 of 7', '12 %']);
});

test('swap reasons must point at this match', () => {
  const issues = [];
  const checked = validateSwap({ verdict: 'swap', hero: 'Soldier: 76', at: '4:00', reasons: [{ timestamp: '1:12', text: 'Genji killed you again from above.' }, { timestamp: '0:00', text: 'Soldier counters Genji.' }] },
    { pool: ['sierra', 'soldier-76'], moments: [70, 250], duration: 600 }, issues);
  assert.ok(checked.verdict === 'swap' && checked.hero === 'Soldier: 76' && !checked.worthLearning);
  assert.deepEqual(checked.reasons.map((r) => r.timestamp), ['1:12']);
  assert.ok(issues.some((i) => i.message.includes('Swap reason at "0:00" dropped')));
  const outside = validateSwap({ verdict: 'swap', hero: 'Cassidy', at: '', reasons: [{ timestamp: '4:10', text: 'Genji again.' }] }, { pool: ['sierra'], moments: [250], duration: 600 }, issues);
  assert.ok(outside.worthLearning && outside.at === '4:10');
  assert.equal(validateSwap({ verdict: 'swap', hero: 'Nobody', reasons: [{ timestamp: '1:12', text: 'x' }] }, { pool: [], moments: [70], duration: 600 }, issues).verdict, 'unclear');
  assert.equal(validateSwap({ verdict: 'stay', reasons: [{ timestamp: '9:00', text: 'x' }] }, { pool: [], moments: [70], duration: 600 }, issues).verdict, 'unclear');
  const stay = validateSwap({ verdict: 'stay', hero: 'Ana', at: '1:00', reasons: [{ timestamp: '1:10', text: 'You won the duels.' }] }, { pool: [], moments: [70], duration: 600 }, issues);
  assert.ok(stay.verdict === 'stay' && stay.hero === '' && stay.at === '');
  const text = swapPromptText({ pool: ['sierra', 'soldier-76'], results: ['Sierra: 9 matches, 5 wins, 4 losses'], meta: ['Sierra: 51.2 % win rate, 3.1 % pick rate'], kits: ['Sierra: Anchor Drone, Helix Rifle'] },
    { heroes: ['sierra'], swaps: [{ time: 390, heroKey: 'soldier-76' }], enemies: [{ time: 70, heroKeys: ['genji', 'ana'] }], deaths: storyTimeline.deaths });
  assert.ok(text.includes('Heroes the player played: Sierra. Swaps: 6:30 to Soldier: 76.'));
  assert.ok(text.includes('Enemy heroes seen: 1:10 Genji, Ana.'));
  assert.ok(text.includes('deaths by killer hero (counted on their computer): Genji 2, Ana 1.'));
  assert.ok(text.includes('hero pool: Sierra, Soldier: 76.') && text.includes('Sierra: 51.2 % win rate') && text.includes('trust them over your training knowledge'));
});

test('objective play is scored by the positioning specialist, and prompts carry no em dashes', () => {
  const context = { inGameName: 'Rookie', role: 'damage', heroKeys: ['soldier-76'], hasAudio: true, duration: 600 };
  const prompt = prompts.specialists(['positioning', 'decisionMaking'], context, null, [], { fights: [], deaths: [] });
  assert.ok(prompt.includes('Objective play (objectivePlay)'));
  const head = prompts.orchestrator(context, { categories: [], findings: [], deaths: [], habitChecks: [] }, [],
    { findings: [0], deaths: [], pairs: [], clips: [], wholeMatchFPS: 0.5, onWholeMatch: [] }, 'Fights (numbered):');
  assert.ok(head.includes('1. verifications: for each of these items, watch its moment and give a verdict: F0.'));
  assert.ok(head.includes('9. swap:'));
  for (const text of [prompt.split('--- RUBRIC ---')[0], head.split('--- RUBRIC ---')[0]]) assert.ok(!text.includes('—'));
});

// ---------- Rechecks, swap inputs and what a report stores ----------

test('a learned habit is rechecked every 10 analysed matches and slips after 2 misses', async () => {
  const { recheckDue, hasSlipped } = await import('../src/shared/training.js');
  const day = (n) => new Date(Date.UTC(2026, 10, n)).toISOString();
  const learned = [{ id: 'a', endedAt: day(1), lastChecked: null }, { id: 'b', endedAt: day(2), lastChecked: null }];
  const analysed = Array.from({ length: 8 }, (_, i) => day(3 + i));
  assert.equal(recheckDue(learned, analysed, day(20)), null); // the 9th match since
  assert.equal(recheckDue(learned, [...analysed, day(12)], day(20)), 'a'); // the 10th: the one waiting longest
  assert.equal(recheckDue([{ id: 'a', endedAt: day(1), lastChecked: day(12) }, learned[1]], [...analysed, day(12), day(13)], day(20)), null);
  assert.equal(recheckDue([], analysed, day(20)), null);
  assert.ok(hasSlipped([{ done: 1, total: 4 }, { done: 1, total: 3 }]));
  assert.ok(!hasSlipped([{ done: 1, total: 4 }, { done: 3, total: 4 }]));
  assert.ok(!hasSlipped([{ done: 0, total: 1 }, { done: 1, total: 4 }])); // a single moment doesn't count
});

test('the swap coach gets your pool, your results and the rates at your rank', async () => {
  const { swapInputs } = await import('../src/shared/meta.js');
  const profile = { region: 'europe', platform: 'battlenet', roles: [{ role: 'damage', rank: { tier: 'bronze', division: 1 }, heroKeys: ['sierra', 'soldier-76'] }] };
  const matches = [{ heroKeys: ['sierra'], result: 'win' }, { heroKeys: ['sierra'], result: 'loss' }, { heroKeys: ['genji'], result: 'unknown' }, { heroKeys: ['sierra'], result: 'win', isReference: true }];
  const heroStats = [{ query: 'bronze|europe|pc|competitive', fetchedAt: '2026-11-27T10:00:00Z', stats: { sierra: { pickrate: 3.1, winrate: 51.24, banrate: 0 }, ana: { pickrate: 9, winrate: 50, banrate: 0 } } }];
  const roles = { sierra: 'damage', 'soldier-76': 'damage', ana: 'support' };
  const inputs = swapInputs({ match: { role: 'damage', heroKeys: ['sierra'] }, profile, matches, heroStats, kits: { sierra: { abilities: { 'Helix Rifle': 'x', 'Anchor Drone': 'y' } } }, heroRole: (k) => roles[k] });
  assert.deepEqual(inputs.pool, ['sierra', 'soldier-76']);
  assert.deepEqual(inputs.results, ['Sierra: 2 matches, 1 wins, 1 losses']);
  assert.deepEqual(inputs.meta, ['Sierra: 51.2 % win rate, 3.1 % pick rate']);
  assert.deepEqual(inputs.kits, ['Sierra: Anchor Drone, Helix Rifle']);
  assert.equal(inputs.metaDate, '2026-11-27T10:00:00Z');
});

test('a report stores the video checks, where each death came from, the story, the swap and the recheck', async () => {
  const { Database } = await import('../src/main/db.js');
  const db = new Database(null);
  const match = db.addMatch({ playedAt: '2026-11-20T19:00:00Z', role: 'damage', heroKeys: ['soldier-76'], mapKey: 'hollywood', video: { path: 'x.mp4', durationSeconds: 600 } });
  const report = {
    categories: [], summary: 'S.', drill: { title: 'D', steps: ['x'] }, topMistakes: [0], strengths: [], overallScore: null,
    findings: [{ ...mistake('1:00'), check: { verdict: 'confirmed', saw: 'In the open.' } }],
    deaths: [{ ...death('5:00'), check: { verdict: 'unclear', saw: 'Smoke.' } }],
    habitChecks: [{ timestamp: '1:00', done: true, evidence: 'e' }, { timestamp: '2:00', done: false, evidence: 'e', habit: 'recheck' }],
    matchStory: { fights: [], patterns: [{ text: 'You died 1 times.', factIds: ['N1'] }] }, swap: { verdict: 'stay', hero: '', worthLearning: false, at: '', reasons: [] },
  };
  const outcome = { report, models: ['gemini-4-hydrogen'], requestCount: 5, usage: { input: 1, output: 1 }, issues: [], rubricVersion: '1.5',
    timeline: { fights: [], deaths: [{ time: 301, source: 'hud' }], eliminations: [], result: 'loss' },
    detected: { heroKeys: [], mapKey: null, scoreboard: null, enemyHeroes: [{ time: 70, heroKeys: ['genji', 'ana'] }], swaps: [{ time: 390, heroKey: 'sierra' }] },
    remote: { uri: 'https://x/files/a', name: 'files/a' } };
  const run = db.saveReport(match.id, outcome, { mode: 'lean', startedAt: '2026-11-20T19:30:00Z', profile: { roles: [] }, habitID: 'h1', recheckID: 'h0', promptVersion: 'p10w' });
  assert.equal(run.findings[0].verification, 'confirmed');
  assert.equal(run.deaths[0].verification, 'unclear');
  assert.equal(run.deaths[0].source, 'hud');
  assert.deepEqual(run.habitChecks.map((c) => [c.habitID, c.isRecheck]), [['h1', false], ['h0', true]]);
  assert.equal(run.matchStory.patterns.length, 1);
  assert.equal(run.swap.verdict, 'stay');
  const events = db.match(match.id).events.filter((e) => e.source === 'gemini');
  assert.ok(events.some((e) => e.kind === 'enemyHeroes' && e.payload === 'genji,ana'));
  assert.ok(events.some((e) => e.kind === 'swap' && e.payload === 'sierra'));
});

test('a report earns at most 2 guide searches, and the guide opens at the moment that teaches the fix', async () => {
  const { reportSearches, guideMoment } = await import('../src/main/learn.js');
  const searches = reportSearches({ runID: 'r1', topCategory: 'positioning', heroKey: 'sierra', rank: { tier: 'bronze', division: 1 }, swapHero: 'cassidy' });
  assert.deepEqual(searches.map((s) => s.query), ['Sierra positioning Bronze Overwatch guide', 'Cassidy guide Overwatch']);
  assert.deepEqual(searches.map((s) => s.reason), ['Positioning on Sierra', 'Cassidy, the hero the coach suggests swapping to']);
  assert.equal(reportSearches({ runID: 'r1', topCategory: null, heroKey: 'sierra' }).length, 0);
  assert.equal(guideMoment([{ timestamp: '0:40', category: 'aim' }, { timestamp: '2:10', category: 'positioning' }], 'positioning'), 130);
  assert.equal(guideMoment([{ timestamp: '0:40', category: 'aim' }], 'positioning'), 40);
  assert.equal(guideMoment([], 'aim'), null);
});
