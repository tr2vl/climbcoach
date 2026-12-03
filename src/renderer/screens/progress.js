// Progress: your scores over time, recurring mistakes, deaths, heroes, sessions and the weekly report.
import { heroName } from '../../shared/catalog.js';
import { activeHabit, BEST_MODEL, modelName } from '../../shared/training.js';
import { averageModel, bestOverallSeries, bestRolling, byHero, categoryAverages, deathCauses, disputeStats, overallSeries, recurringMistakes, summaries, trend, weekStart, weeklyDigest } from '../../shared/progress.js';
import { DROP_OFF, disagreements, dropOff, gameRows, honestByHero, honestMatches, honestValues, longestLossStreak, played, sessions, streakRows, TILT_STREAK } from '../../shared/sessions.js';
import { categoryName, scoreBand } from '../../shared/rubric.js';
import { bar, emptyState, percent, scoreChart, scoreColor } from '../components.js';
import { button, h, panel, screen, sectionTitle, statTile } from '../ui.js';

export function progressScreen(app) {
  const list = summaries(app.data.matches);
  const subtitle = 'Your scores over time. Averages and recurring mistakes use the last 10 analysed matches.';
  if (!list.length) {
    return screen('Progress', subtitle, panel({}, emptyState('progress', 'No analysed matches yet', 'Trends start with your first report. Record a match from the Dashboard; the analysis runs by itself.', 'Go to Dashboard (Ctrl+1)', () => app.navigate('dashboard'))));
  }
  const series = overallSeries(list);
  // Score trends use only reports written entirely by one model (averageModel): scores from different models aren't comparable.
  const best = list.filter((s) => s.best);
  const model = averageModel(list);
  const t = trend(bestOverallSeries(list).map((p) => p.score));
  const averages = categoryAverages(best);
  const hollow = series.some((p) => !p.best);
  const ranked = Object.entries(averages).sort((a, b) => b[1] - a[1]);
  const habit = activeHabit(app.data.habits);
  const arrow = { improving: '↑ Improving', declining: '↓ Declining', flat: '→ Flat' };
  return screen('Progress', subtitle,
    h('div', { class: 'stat-tiles' },
      statTile('Analysed matches', String(list.length)),
      statTile('Last 10 average', t ? t.recent.toFixed(1) : '–', t ? `${arrow[t.direction]}${t.previous != null ? ` (from ${t.previous.toFixed(1)})` : ''}${model && model !== BEST_MODEL ? `, ${modelName(model)} reports` : ''}` : null),
      ranked[0] ? statTile('Best category', categoryName(ranked[0][0]), ranked[0][1].toFixed(1)) : null,
      ranked.at(-1) ? statTile('Weakest category', categoryName(ranked.at(-1)[0]), ranked.at(-1)[1].toFixed(1)) : null),
    panel({ accent: 'var(--orange)' }, sectionTitle('Overall score', h('span', { class: 'caption' }, 'Dots: each match · Line: 10-match average')),
      series.length ? scoreChart(series, bestRolling(series)) : h('div', { class: 'muted' }, 'No overall score yet: too few categories were assessable.'),
      hollow || (model && model !== BEST_MODEL) ? h('div', { class: 'caption' }, averageNote(list, model)) : null),
    panel({}, sectionTitle(model && model !== BEST_MODEL ? `Categories, last 10 ${modelName(model)} reports` : 'Categories, last 10 reports'),
      ranked.length ? h('div', { class: 'grid-2' }, ranked.map(([category, value]) => h('div', { class: 'stack', style: { gap: '4px' } },
        h('div', { class: 'row' }, h('span', { class: 'heading grow' }, categoryName(category)), h('span', { class: 'heading', style: { color: scoreColor(value) } }, value.toFixed(1))),
        bar(value / 10, scoreColor(value)), h('div', { class: 'caption' }, scoreBand(value)))))
        : h('div', { class: 'muted' }, 'No report written by a single model yet. Category scores start with the first one.')),
    honestPanel(app),
    recurringPanel(list),
    deathsPanel(list),
    heroesPanel(list),
    sessionsPanel(app),
    weeklyPanel(app, list, habit),
    disputesPanel(app));
}

/** Which reports the averages use, and why the hollow dots don't count (port of ProgressScreen.averageNote). */
function averageNote(list, model) {
  const best = modelName(BEST_MODEL);
  if (!model) return 'Every report so far was written by more than one model, so there is no average yet. Scores from different models don\'t compare.';
  if (model === BEST_MODEL) return `Hollow dots: reports written partly or entirely by another model. Scores from different models don't compare, so only reports written entirely by ${best} form the line, the averages and the category scores.`;
  const bestCount = list.filter((s) => s.bestModelOnly).length;
  const used = list.filter((s) => s.best).length;
  return `${best} has written ${bestCount} whole report${bestCount === 1 ? '' : 's'} so far, so the averages use your ${used} reports from ${modelName(model)} until it has written 3. `
    + 'Hollow dots: reports by another model or by several, left out because scores from different models don\'t compare.';
}

function recurringPanel(list) {
  const items = recurringMistakes(list);
  return panel({ accent: 'var(--warning)' }, sectionTitle('Recurring mistakes'),
    items.length ? items.map((r) => h('div', { class: 'row' }, h('span', { class: 'heading', style: { width: '200px' } }, categoryName(r.category)),
      h('div', { class: 'grow' }, bar(r.share, 'var(--warning)')),
      h('span', { class: 'caption', style: { width: '260px' } }, `${r.matches} of ${r.outOf} matches · ${r.inTopThree}× among the costliest`)))
      : h('div', { class: 'muted' }, 'No mistake category shows up in 3 or more of your last 10 matches.'));
}

function deathsPanel(list) {
  const causes = deathCauses(list);
  if (!causes.length) return null;
  const totals = list.slice(-10);
  const reviewed = totals.reduce((s, m) => s + m.reviewedDeaths, 0);
  const avoidable = totals.reduce((s, m) => s + m.avoidableDeaths, 0);
  const first = totals.reduce((s, m) => s + m.firstDeaths, 0);
  return panel({}, sectionTitle('Deaths, last 10 matches'),
    h('div', { class: 'stat-tiles' }, statTile('Reviewed deaths', String(reviewed)),
      statTile('Avoidable', reviewed ? percent(avoidable / reviewed) : '–'), statTile('First death of a fight', reviewed ? percent(first / reviewed) : '–')),
    causes.map((c) => h('div', { class: 'row' }, h('span', { style: { width: '140px', textTransform: 'capitalize' } }, c.cause), h('div', { class: 'grow' }, bar(c.share, 'var(--danger)')),
      h('span', { class: 'caption', style: { width: '90px', textAlign: 'right' } }, `${c.count} · ${percent(c.share)}`))));
}

function heroesPanel(list) {
  const rows = byHero(list);
  if (!rows.length) return null;
  return panel({}, sectionTitle('By hero'),
    h('table', { class: 'table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Hero'), h('th', {}, 'Matches'), h('th', {}, 'Win rate'), h('th', {}, 'Average score'))),
      h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, heroName(r.key)), h('td', {}, r.matches), h('td', {}, r.winRate != null ? percent(r.winRate) : '–'),
        h('td', { style: { color: scoreColor(r.averageOverall) } }, r.averageOverall != null ? r.averageOverall.toFixed(1) : '–'))))));
}

const pct = (value) => (value != null ? `${Math.round(value * 100)} %` : '–');
const num = (value, digits) => (value != null ? value.toFixed(digits) : '–');

/** Worked out on this PC from the scoreboard and the reports, with no AI (port of HonestStatsPanel). */
function honestPanel(app) {
  const all = honestMatches(app.data.matches).sort((a, b) => new Date(a.playedAt) - new Date(b.playedAt));
  if (all.length < 2) return null;
  const recent = honestValues(all.slice(-10));
  const before = all.length > 10 ? honestValues(all.slice(0, -10).slice(-10)) : null;
  const was = (value, digits) => (value != null ? `Was ${value.toFixed(digits)} in the matches before` : null);
  const heroes = honestByHero(all);
  const firstDetail = [before?.firstDeathRate != null ? `Was ${pct(before.firstDeathRate)}` : null, 'Share of fights where you were the first to die',
    recent.coachJudgedFirstDeaths ? 'judged by the coach\'s death reviews' : null].filter(Boolean).join('. ');
  return panel({}, sectionTitle('Honest stats'),
    h('div', { class: 'caption' }, `Worked out on this PC from the scoreboard and your reports, with no AI. Last ${recent.matches} matches${before ? `, compared with the ${before.matches} before` : ''}.`),
    h('div', { class: 'stat-tiles' },
      statTile('Deaths per 10 min', num(recent.deathsPer10, 1), was(before?.deathsPer10, 1)),
      statTile('Died first', pct(recent.firstDeathRate), firstDetail),
      statTile('Eliminations per death', num(recent.eliminationsPerDeath, 2), was(before?.eliminationsPerDeath, 2)),
      statTile('Damage per death', num(recent.damagePerDeath, 0), was(before?.damagePerDeath, 0))),
    disagreements(all).map((line) => h('div', { style: { color: 'var(--warning)' } }, `⚠ ${line}`)),
    heroes.length > 1 ? h('table', { class: 'table' }, h('thead', {}, h('tr', {}, ['By hero', 'Matches', 'Deaths/10 min', 'Died first', 'Elims/death'].map((t) => h('th', {}, t)))),
      h('tbody', {}, heroes.map((r) => h('tr', {}, h('td', {}, heroName(r.hero)), h('td', {}, r.values.matches), h('td', {}, num(r.values.deathsPer10, 1)),
        h('td', {}, pct(r.values.firstDeathRate)), h('td', {}, num(r.values.eliminationsPerDeath, 2)))))) : null);
}

/** Sessions and tilt: by game number, after loss streaks, and where your play drops off (port of SessionsPanel). */
function sessionsPanel(app) {
  const list = played(app.data.matches);
  if (list.length < 3) return null;
  const honest = honestMatches(app.data.matches);
  const rows = gameRows(list, honest);
  const streak = streakRows(list, honest);
  const drop = dropOff(list, honest);
  const count = sessions(list).length;
  const cells = (r) => [h('td', {}, r.label), h('td', {}, r.group.matches), h('td', {}, pct(r.group.winRate)), h('td', {}, num(r.stats.deathsPer10, 1)),
    h('td', {}, pct(r.stats.firstDeathRate)), h('td', {}, num(r.group.averageOverall, 1))];
  return panel({}, sectionTitle('Sessions and tilt', h('span', { class: 'caption' }, `Longest loss streak: ${longestLossStreak(list)}`)),
    h('div', { class: 'caption' }, 'A break of 30 minutes or more between one match\'s end and the next match\'s start begins a new session.'),
    drop ? h('div', { class: 'row top' }, h('span', { class: 'tag', style: { '--tag-color': 'var(--danger)' } }, 'Drop-off'), h('span', {}, drop.line))
      : h('div', { class: 'caption' }, count < DROP_OFF.sessions
        ? `The drop-off rule speaks after ${DROP_OFF.sessions} sessions (${count} so far).`
        : 'No drop-off late in your sessions: your win rate and deaths hold up from game to game.'),
    h('table', { class: 'table' }, h('thead', {}, h('tr', {}, ['In the session', 'Matches', 'Win rate', 'Deaths / 10 min', 'Died first', 'Avg score'].map((t) => h('th', {}, t)))),
      h('tbody', {}, rows.map((r) => h('tr', {}, cells(r))),
        h('tr', {}, h('th', { colspan: 6 }, `After loss streaks (${TILT_STREAK}+ in a row)`)),
        h('tr', {}, cells(streak.onStreak)), h('tr', {}, cells(streak.otherwise)))));
}

function weeklyPanel(app, list, habit) {
  const digest = weeklyDigest(list, new Date(), habit);
  const block = (label, text) => h('div', { class: 'stack', style: { gap: '2px' } }, h('div', { class: 'overline' }, label), h('div', {}, text));
  return panel({ accent: 'var(--blue)' },
    sectionTitle(`This week · since ${digest.weekStart.toLocaleDateString([], { day: 'numeric', month: 'short' })}`,
      h('span', { class: 'caption' }, `${digest.matches} analysed · ${digest.wins} W · ${digest.losses} L${digest.averageOverall != null ? ` · average ${digest.averageOverall.toFixed(1)}` : ''}${digest.previousAverage != null ? ` (last week ${digest.previousAverage.toFixed(1)})` : ''}`)),
    block('What went right', digest.doingRight), block('What went wrong', digest.doingWrong), block('Fix next', digest.fixNext),
    h('div', { class: 'caption' }, 'Worked out on this PC from your reports, with no AI. Praise only where a category reached the band above your lobbies.'),
    playstyleSection(app, digest),
    previousPlaystyle(app));
}

/** The week's playstyle review from Gemini (one text request on a flash model), or the button to write it. */
function playstyleSection(app, digest) {
  const week = weekStart(new Date()).toISOString();
  const review = app.playstyle?.reviews?.[week];
  const writing = app.playstyle?.writing === week;
  const ui = app.ui.playstyle ?? (app.ui.playstyle = {});
  const write = async () => {
    ui.error = null;
    try { await app.climb.playstyle.write(week); } catch (error) { ui.error = error.message; app.refresh(); }
  };
  return h('div', { class: 'stack', style: { gap: '8px', marginTop: '6px' } },
    h('div', { class: 'row' }, h('div', { class: 'overline grow' }, 'Playstyle this week'),
      writing ? h('span', { class: 'caption' }, 'Writing…')
        : button(review ? 'Write it again' : 'Write playstyle review', write, { disabled: digest.matches < 2, title: 'One text request on gemini-3.8-flash (Flash Lite when it\'s busy); your match reports keep Gemini 4 Hydrogen\'s requests' })),
    review ? playstyleView(review) : digest.matches < 2 ? h('div', { class: 'caption' }, 'Needs 2 analysed matches this week.') : null,
    ui.error ? h('div', { class: 'caption', style: { color: 'var(--warning)' } }, ui.error) : null);
}

/** Last week's review, written by itself on the first start after the week ended. */
function previousPlaystyle(app) {
  const last = weekStart(new Date(Date.now() - 7 * 86_400_000)).toISOString();
  const review = app.playstyle?.reviews?.[last];
  return review ? h('details', {}, h('summary', {}, 'Last week\'s playstyle review'), playstyleView(review)) : null;
}

function playstyleView(review) {
  return h('div', { class: 'stack', style: { gap: '6px' } },
    h('div', {}, review.summary),
    review.tendencies.map((t, i) => h('div', { class: 'stack', style: { gap: '2px' } }, h('div', { class: 'heading' }, `${i + 1}. ${t.text}`),
      h('div', { class: 'caption' }, t.refs.map((r) => `${review.matchLabels?.[r.match] ?? r.match} ${r.timestamp}`).join(' · ')))),
    review.habitRelation ? h('div', { class: 'caption' }, `◎ ${review.habitRelation}`) : null,
    review.model ? h('div', { class: 'caption' }, `Written by ${review.model}.`) : null);
}

function disputesPanel(app) {
  const stats = disputeStats(app.data.matches);
  if (!stats.disputed) return null;
  return panel({}, sectionTitle('Findings you disputed', h('span', { class: 'caption' }, `${stats.disputed} of ${stats.total}`)),
    stats.byCategory.map((r) => h('div', { class: 'row' }, h('span', { style: { width: '220px' } }, categoryName(r.key)), h('span', { class: 'caption' }, `${r.disputed} of ${r.total} (${percent(r.share)})`))),
    h('div', { class: 'caption' }, 'Disputed findings stop counting toward your trends, your common mistakes and your habit.'));
}
