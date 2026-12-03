// The system prompts. Every analyzer prompt embeds the rubric verbatim, honesty rules included.
// (Port of PromptBuilder p11; Windows adds the match range of a recording that wasn't cut.)
import { heroName, modeName, rankText, roleName } from '../../shared/catalog.js';
import { categoryName, formatTimestamp, lobbyLine, MISTAKES_PER_CATEGORY } from '../../shared/rubric.js';
import { RUBRIC_TEXT } from '../../shared/rubric-text.js';
import { checklistFor, CHECKLIST_VERSION } from '../../shared/checklists.js';
import { SPECIALISTS } from './specialists.js';
import { deathID, findingID, isEmptyPlan } from './verification.js';

export const PROMPT_VERSION = 'p11w';
export const RECHECK_TAG = 'recheck';

const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);
const heroNames = (context) => context.heroKeys.map(heroName).join(', ') || 'unknown';

export function scout(context, hints, readsScoreboard = false) {
  return `You are the scout pass of ClimbCoach, an Overwatch coaching app. You map one recording of the player's own match so that specialist coaches know where to look. You do not judge the play.

${matchFacts(context)}

Find, using absolute video time (m:ss):
- Every team fight: start at the first real damage exchange, end at the last kill or when one team backs off. Outcome from the player's team's view, and kills for and against from the kill feed.
- Every death of the player: the kill feed line with the player as victim, or the view switching to the death or spectator screen. Give the killer's hero only if you clearly see it (the "ELIMINATED BY" banner, the killer on screen, or the kill feed icon); otherwise an empty string. The roster has heroes newer than your training data: never map an unfamiliar hero to a similar-looking older one. A wrong hero is worse than none.
- Every elimination by the player in the kill feed.
- The match result from the end screen, or "unknown".
- The heroes the player played, in order (from the weapon, abilities and HUD), and the map.
- enemyHeroes: the enemy team's heroes each time you can clearly see them: the kill feed (enemy names sit on red plates next to the hero icon), the kill cam, the scoreboard, or an enemy on screen. One entry per moment, listing every enemy hero clearly visible then. The same rule as for killers: never map an unfamiliar hero to a similar-looking older one. An empty list is better than a wrong hero.
- mySwaps: every time the player switches hero, the time the new hero is first played and that hero.
List only what you can actually see or hear. Leave out anything you are unsure about.
${readsScoreboard ? scoreboardTask(context.inGameName) : ''}
${hintBlock(hints)}`;
}

export function scoreboardTask(playerName) {
  const row = playerName?.trim() ? `the row of the player "${playerName.trim()}" (highlighted)` : 'the player\'s own row (it is highlighted)';
  return `The image after the video is the final Tab scoreboard. Also fill "scoreboard": find ${row} and copy its numbers exactly as shown: E (eliminations), A (assists), D (deaths), DMG (damage), H (healing), MIT (mitigation), as plain integers. If the row isn't readable, set visible to false and every number to 0. Never guess a number.`;
}

export function specialists(group, context, clips, unsupported, timeline) {
  const specs = group.map((key) => SPECIALISTS[key]);
  const categories = specs.flatMap((s) => s.categories);
  return `You are the ${specs.map((s) => s.title).join(', ')} specialist${group.length > 1 ? 's' : ''} of ClimbCoach, a strict Overwatch coach. You review one recording of the player's own match.
${specs.map((s) => `- ${s.title}: ${s.brief}`).join('\n')}

You score only these categories, each exactly once: ${categories.map((c) => `${categoryName(c)} (${c})`).join(', ')}.

${matchFacts(context)}

${footageText(clips)}
${unsupportedText(unsupported)}
${checklistText(group, context)}
${timelineText(timeline)}
${habitTask(group, context)}

How to answer:
1. Follow the rubric below exactly, including its evidence rules and honesty rules.
2. Set assessable to false and score to 0 whenever the rubric's "Not assessable when" applies or you have fewer than 2 independent timestamps for a category.
3. Every finding is one moment: absolute timestamp, what is visible or audible then (evidence), impact 1–5 (1 minor, 3 cost a duel or tempo, 5 lost the fight or the objective), and for mistakes one concrete fix that follows the rubric's fix rule: when it applies and what to do instead (a position, a timing or a target), never just "use cover".
4. Report only mistakes with a visible cost (a death, a lost duel or fight, a large share of health lost, a wasted cooldown or ultimate, lost objective time): at most ${MISTAKES_PER_CATEGORY} per category, the costliest, fewer is fine (honesty rule 7). Being seen, or a peek that dealt damage and got back to cover, is not a mistake. Also report strengths: moments where the play matches the strength anchor of the lobby level above or higher (honesty rule 6), whatever the category's score. Only real moments with visible evidence. No padding.
5. ${voiceRule(context)} Critique the play, never the person. English only.

--- RUBRIC ---
${RUBRIC_TEXT}`;
}

const EMPTY_PLAN = { findings: [], deaths: [], pairs: [], clips: [], wholeMatchFPS: null, onWholeMatch: [] };

export function orchestrator(context, merged, rejected, plan = EMPTY_PLAN, matchData = '') {
  const checking = !isEmptyPlan(plan);
  const video = plan.clips.length > 0 || plan.wholeMatchFPS != null;
  const intro = checking
    ? 'Before you decide, you check them on video: the clips before this text each start with a line naming the items they show.'
    : video ? 'You also get the whole match at a low frame rate, for the match story.' : 'You don\'t see the video; work only from this material.';
  const n = (step) => (checking ? step + 2 : step);
  return `You are the head coach of ClimbCoach. Specialist coaches reviewed one recording of the player's match. Their scores, numbered findings (F0, F1, ...) and death reviews (D0, D1, ...) are below. ${intro}

${matchFacts(context)}

Your tasks:
${verificationTasks(plan)}
${n(1)}. contradictions: when two findings or a finding and a score contradict each other (for example "in cover" and "in the open" at the same moment), drop the weaker-evidenced finding by its number and give the reason.
${n(2)}. topMistakes: the numbers of the up to 3 mistakes that cost the most, most costly first. Never a low-confidence finding.${checking ? ' Only findings you confirmed on video count.' : ''}
${n(3)}. strengths: the numbers of up to 3 strength findings worth keeping, strongest first, only from categories with 2 or more medium- or high-confidence strength moments (honesty rule 6). Otherwise an empty list.
${n(4)}. ${drillTask(context)}
${n(5)}. summary: 2 to 4 sentences in the voice of a strict pro coach: what decided the fights, with timestamps. Cite only timestamps of findings and deaths you keep (within 2 seconds). Critique the play, not the person. No praise the rubric doesn't allow.${habitSummaryTask(context, merged)}
${n(6)}. matchStory: fights: for each numbered fight below, its number, the outcome (won, lost, even or unclear), the player's part in it in one sentence, and the deciding moment (timestamp, inside the fight). patterns: 2 to 4 patterns across the match. Any count or percentage in a pattern must be one of the local numbers below, quoted exactly, with its id in factIds. Never count anything yourself.
${n(7)}. swap: should the player have swapped hero? verdict stay, swap or unclear. hero: the hero to swap to, from the player's hero pool; if the best option is outside it, name it and set worthLearning true; "" when staying or unclear. at: the timestamp where the swap should have happened, "" when staying. reasons: one sentence each, citing a moment of this match by its timestamp (a death, a finding or an enemy hero seen). "X counters Y" without a moment from this match is not a reason. Use the win and pick rates and kits only as background. Never guess an unfamiliar hero.
${rejectedText(rejected)}

--- MATCH DATA ---
${matchData}

--- SPECIALIST MATERIAL ---
${material(merged)}

--- RUBRIC ---
${RUBRIC_TEXT}`;
}

/** The video checks, when there are clips to check. */
export function verificationTasks(plan) {
  if (isEmptyPlan(plan)) return '';
  const items = [...plan.findings.map(findingID), ...plan.deaths.map(deathID)].join(', ');
  const lines = [`1. verifications: for each of these items, watch its moment and give a verdict: ${items}. confirmed: the video shows what the finding or death review says. rejected: the video shows something else. unclear: the footage doesn't show enough to tell. In "saw", say what is actually visible at that time. Judge only what you see.`];
  lines.push(plan.pairs.length
    ? `2. pairRulings: for each pair (${plan.pairs.map((p) => `${p.id} = F${p.first} and F${p.second}`).join(', ')}), findings from different specialists within 3 seconds of each other: give the finding the video supports (its F number), or "both" when they don't contradict each other, and the reason.`
    : '2. pairRulings: an empty list.');
  if (plan.onWholeMatch.length) lines.push(`These items are only on the low-frame-rate whole-match video, so judge them there: ${plan.onWholeMatch.join(', ')}.`);
  return lines.join('\n');
}

export function matchFacts(context) {
  const name = context.inGameName?.trim() ?? '';
  const lines = [
    'Match facts:',
    context.isReference
      ? '- Reference recording: a better player\'s match from their first-person view, which the app\'s user studies. It is not the user\'s match. Score it with exactly the same rubric and anchors: a higher rank earns no extra points.'
      : `- The video is the player's own first-person view${name ? `. In-game name: "${name}".` : '.'}`,
    `- Role: ${roleName(context.role)}, rank ${context.rank ? rankText(context.rank) : 'unranked'}. Heroes: ${heroNames(context)}.`,
    lobbyLine(context.rank),
    `- Map: ${context.mapName ?? 'unknown'}${context.mode ? ` (${modeName(context.mode)})` : ''}.`,
    `- Result: ${context.result && context.result !== 'unknown' ? context.result.charAt(0).toUpperCase() + context.result.slice(1) : 'unknown'}. Video length: ${formatTimestamp(context.videoDuration ?? context.duration)}.`,
  ];
  const range = context.range;
  if (range && (range.start > 1 || range.end < (context.videoDuration ?? range.end) - 1)) {
    lines.push(`- The match itself runs from ${formatTimestamp(range.start)} to ${formatTimestamp(range.end)} of the video; queue and menus outside that are not part of it. Timestamps are still absolute video time.`);
  }
  if (!context.hasAudio) lines.push('- The video has no audio track: score audio cues as not observable.');
  if (context.isLiveRecording) {
    lines.push('- Recorded live, not from the replay viewer: there is no ult bar for all 10 players, so enemy ult status can\'t be read.');
    lines.push('- Voice chat between the player\'s friends may be audible. Never score, quote or judge voice comms.');
  } else {
    lines.push('- Recorded from the replay viewer or imported: the top bar may show ult % for all 10 players.');
  }
  return lines.join('\n');
}

export const voiceRule = (context) => (context.isReference ? 'Refer to the player as "they"; the user is studying them.' : 'Speak to the player as "you".');

function footageText(clips) {
  if (!clips) return 'Footage: the whole match at 1 frame per second, with audio if present.';
  const fps = clips[0] ? `${clips[0].fps}` : '?';
  return `Footage: ${clips.length} clips of the match at ${fps} frames per second. A line before each clip gives its absolute start and end time. Report every timestamp as absolute video time (the time in the full recording), never relative to a clip. Never report a moment outside the clips.`;
}

const unsupportedText = (categories) => (categories.length
  ? `This footage can't support these categories; mark them not assessable: ${categories.map(categoryName).join(', ')}.` : '');

function checklistText(group, context) {
  if (!group.includes('heroMechanics')) return '';
  const blocks = context.heroKeys.map((key) => {
    const items = checklistFor(key);
    return items ? `${heroName(key)} checklist:\n${items.map((item) => `- ${item}`).join('\n')}${kitText(heroName(key), context.heroKits?.[key])}`
      : `${heroName(key)}: no checklist, so don't assess this hero's mechanics.`;
  });
  return `Hero checklists (version ${CHECKLIST_VERSION}):\n${blocks.join('\n')}`;
}

/** A hero's current kit for the prompt: abilities, perks and hit points, marked as the current patch. */
export function kitText(name, note) {
  const kit = note?.kit;
  if (!kit || !Object.keys(kit.abilities ?? {}).length) return '';
  const date = note.fetchedAt ? `, fetched ${new Date(note.fetchedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}` : '';
  const sorted = (object) => Object.entries(object ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const lines = [`${name}'s current kit (OverFast, from Blizzard's hero pages${date}). This is the current patch: where it differs from what you remember, trust it over your training knowledge.`];
  lines.push(...sorted(kit.abilities).map(([k, v]) => `- ${k}: ${v}`));
  lines.push(...sorted(kit.perks).map(([k, v]) => `- Perk ${k}: ${v}`));
  const hp = kit.hitpoints ?? {};
  if (hp.total != null) lines.push(`- Hit points: ${hp.total}${hp.armor > 0 ? ` (armor ${hp.armor})` : ''}${hp.shields > 0 ? ` (shields ${hp.shields})` : ''}.`);
  return `\n${lines.join('\n')}`;
}

function timelineText(timeline) {
  const lines = [];
  if (timeline.deaths.length) {
    lines.push(`The player's deaths, from the scout pass and the on-device HUD (verify them; they can be wrong): ${timeline.deaths.map((d) => formatTimestamp(d.time) + (d.killerHero ? ` by ${d.killerHero}` : '')
      + (d.source === 'hud' ? ' (seen only by the HUD: kill feed or death screen)' : '')).join(', ')}.`);
  }
  if (timeline.fights.length) {
    lines.push(`Fights found by the scout pass: ${timeline.fights.map((f) => `${formatTimestamp(f.start)}–${formatTimestamp(f.end)} (${f.outcome})`).join(', ')}.`);
  }
  return lines.join('\n');
}

function hintBlock(hints) {
  if (!hints.length) return '';
  return 'On-device text recognition read these HUD events (they can be wrong; verify them). "deathScreen" is when the death or spectator screen became visible; the death itself is a few seconds earlier.\n'
    + hints.map((hint) => `- ${hint}`).join('\n');
}

const owns = (group, habit) => group.flatMap((key) => SPECIALISTS[key].categories).includes(habit.card.category);
/** Whether this group checks the habit you train: the group that owns the habit's category does. */
export const checksCurrentHabit = (group, context) => Boolean(context.habit && !context.isReference && owns(group, context.habit));
/** Whether this group checks the learned habit rechecked in this report. */
export const checksRecheck = (group, context) => Boolean(context.recheck && !context.isReference && owns(group, context.recheck));
/** Whether this group checks any habit (it then answers habitChecks). */
export const checksHabit = (group, context) => checksCurrentHabit(group, context) || checksRecheck(group, context);
/** The habit tags this group's answer may use: "current" and/or "recheck". */
export const habitTags = (group, context) => [...(checksCurrentHabit(group, context) ? ['current'] : []), ...(checksRecheck(group, context) ? [RECHECK_TAG] : [])];

function habitTask(group, context) {
  const sections = [];
  const both = checksCurrentHabit(group, context) && checksRecheck(group, context);
  if (checksCurrentHabit(group, context)) {
    const card = context.habit.card;
    sections.push(`Habit check (rubric "Habit checks"): the player is training one habit, "${card.title}".
- When: ${card.trigger}.
- Do: ${card.action}.
- A coach sees it when: ${card.check}.
For every moment in the footage where the "when" situation comes up, add a habitChecks entry: the absolute timestamp, done true or false, and the evidence visible then${both ? ', with habit "current"' : ''}. Only moments you can actually see; if the situation never comes up, return no entries for it. Habit checks never change a score and are not findings.`);
  }
  if (checksRecheck(group, context)) {
    const card = context.recheck.card;
    sections.push(`Recheck of a learned habit: the player learned "${card.title}" earlier; check it again the same way.
- When: ${card.trigger}.
- Do: ${card.action}.
- A coach sees it when: ${card.check}.
Add a habitChecks entry with habit "recheck" for every moment its "when" situation comes up: the timestamp, done true or false, and the evidence. Only moments you can actually see.`);
  }
  return sections.join('\n');
}

export function drillTask(context) {
  const card = context.habit?.card;
  if (!card || context.isReference) {
    return 'drill: one drill for the next session that targets the costliest mistake. A short title and 2–4 concrete, checkable steps.';
  }
  return `drill: the player trains the habit "${card.title}" (when ${lowerFirst(card.trigger)}, ${lowerFirst(card.action)}). The drill keeps training it: title "${card.title}" and 2–4 concrete, checkable steps for the next session that build on this match's habit misses.`;
}

function habitSummaryTask(context, merged) {
  const habit = context.habit;
  if (!habit || context.isReference) return '';
  const checks = (merged.habitChecks ?? []).filter((c) => c.habit !== RECHECK_TAG);
  const now = checks.length
    ? `This match: done in ${checks.filter((c) => c.done).length} of ${checks.length} checked moments (${checks.map((c) => `${c.timestamp} ${c.done ? 'done' : 'missed'}`).join(', ')}).`
    : 'No moment in this match was checked for the habit.';
  const before = habit.recent.length
    ? `Earlier matches, oldest first: ${habit.recent.map((r) => `${r.done} of ${r.total}`).join(', ')}.`
    : 'There are no earlier checked matches.';
  return ` Add one sentence on the habit "${habit.card.title}", using only these numbers: ${now} ${before}`;
}

const rejectedText = (issues) => (issues.length
  ? `\nYour previous answer was rejected for these reasons. Fix them:\n${issues.map((i) => `- ${i.message}`).join('\n')}` : '');

export function material(merged) {
  const lines = ['Category scores:'];
  for (const c of merged.categories) {
    lines.push(`- ${categoryName(c.category)}: ${c.score ?? 'not assessable'} (${c.confidence}). ${c.rationale} Evidence: ${c.evidence.join(', ')}.`);
  }
  lines.push('Findings:');
  merged.findings.forEach((f, index) => {
    lines.push(`[F${index}] ${f.timestamp} ${categoryName(f.category)} ${f.kind}, impact ${f.impact}, confidence ${f.confidence}: ${f.evidence}${f.fix ? ` Fix: ${f.fix}` : ''}`);
  });
  if (merged.deaths.length) {
    lines.push('Death reviews:');
    for (const [index, d] of merged.deaths.entries()) {
      lines.push(`[D${index}] ${d.timestamp}: cause ${d.cause}, avoidable ${d.avoidable}, first death of fight ${d.firstDeathOfFight ? 'yes' : 'no'}${d.killerHero ? `, killed by ${d.killerHero}` : ''}. Instead: ${d.whatToDoInstead}`);
    }
  }
  return lines.join('\n');
}
