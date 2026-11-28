// What the head coach checks on video before deciding (port of VerificationPlanner): the costliest mistakes, every
// death, and findings from different specialists close in time (possible contradictions). Items are named F<n>
// (findings), D<n> (death reviews) and P<n> (pairs), by their place in the merged specialist material.
import { AUDIO_TOKENS_PER_SECOND, TOKENS_PER_FRAME, part, wholeMatchFPS } from '../gemini/request.js';
import { categoryName, confidenceRank, formatTimestamp, parseTimestamp } from '../../shared/rubric.js';
import { VIDEO_PARTS } from './specialists.js';

export const VERIFY = { maxMistakes: 8, pairWindow: 3, before: 5, after: 5, fps: 5, minimumFPS: 2, budget: 170_000 };

export const findingID = (index) => `F${index}`;
export const deathID = (index) => `D${index}`;

const tokensAt = (groups, rate) => groups.reduce((sum, g) => sum + (g.end - g.start) * (rate * TOKENS_PER_FRAME + AUDIO_TOKENS_PER_SECOND), 0);

/**
 * One clip per moment from 5 s before to 5 s after at 5 fps, overlapping clips joined. Nothing is dropped: past the
 * clip limit neighbours share a clip, past the token budget the frame rate goes down to 2 fps, and whatever still
 * doesn't fit is watched on the whole match at a low frame rate. Budget left after the clips also goes to the whole
 * match (at least 0.2 fps), for the match story.
 * @param {number[]} groupOf the specialist group each merged finding came from (same order as `findings`)
 */
export function planVerification({ findings, groupOf, deaths, duration, maxParts = VIDEO_PARTS.tested }) {
  const time = (text) => {
    const value = parseTimestamp(text);
    return value != null && value <= duration + 1 ? value : null;
  };
  const plan = { findings: [], deaths: [], pairs: [], clips: [], wholeMatchFPS: null, onWholeMatch: [] };
  const moments = [];

  const mistakes = findings.map((f, index) => index)
    .filter((i) => findings[i].kind === 'mistake' && findings[i].confidence !== 'low' && time(findings[i].timestamp) != null)
    .sort((a, b) => (findings[b].impact - findings[a].impact) || (confidenceRank(findings[b].confidence) - confidenceRank(findings[a].confidence)) || (a - b))
    .slice(0, VERIFY.maxMistakes)
    .sort((a, b) => a - b);
  for (const index of mistakes) {
    const finding = findings[index];
    plan.findings.push(index);
    moments.push({ id: findingID(index), time: time(finding.timestamp), label: `${findingID(index)} ${categoryName(finding.category)} mistake at ${finding.timestamp}`, priority: finding.impact });
  }
  deaths.forEach((death, index) => {
    const at = time(death.timestamp);
    if (at == null) return;
    plan.deaths.push(index);
    moments.push({ id: deathID(index), time: at, label: `${deathID(index)} death at ${death.timestamp}`, priority: death.avoidable === 'yes' ? 4 : 3 });
  });
  findings.forEach((first, i) => {
    const a = time(first.timestamp);
    if (a == null) return;
    for (let j = i + 1; j < findings.length; j += 1) {
      if (groupOf[i] == null || groupOf[j] == null || groupOf[i] === groupOf[j]) continue;
      const b = time(findings[j].timestamp);
      if (b == null || Math.abs(a - b) > VERIFY.pairWindow) continue;
      const id = `P${plan.pairs.length + 1}`;
      plan.pairs.push({ id, first: i, second: j });
      moments.push({ id, time: (a + b) / 2, label: `${id} ${findingID(i)} and ${findingID(j)} (different specialists) at ${formatTimestamp((a + b) / 2)}`,
        priority: Math.max(first.impact, findings[j].impact) });
    }
  });
  const wholeMatch = (budget) => (duration > 0 && budget >= duration * (0.2 * TOKENS_PER_FRAME + AUDIO_TOKENS_PER_SECOND) ? wholeMatchFPS(duration, budget) : null);
  if (!moments.length) {
    plan.wholeMatchFPS = wholeMatch(VERIFY.budget);
    return plan;
  }

  let groups = [];
  for (const moment of [...moments].sort((a, b) => a.time - b.time)) {
    const start = Math.max(0, moment.time - VERIFY.before);
    const end = Math.min(duration, moment.time + VERIFY.after);
    const last = groups.at(-1);
    if (last && start <= last.end + 0.5) groups[groups.length - 1] = { start: last.start, end: Math.max(last.end, end), moments: [...last.moments, moment] };
    else groups.push({ start, end, moments: [moment] });
  }
  // One part stays free for the whole match.
  while (groups.length > Math.max(1, maxParts - 1)) {
    let index = 0;
    for (let i = 1; i < groups.length - 1; i += 1) if (groups[i + 1].start - groups[i].end < groups[index + 1].start - groups[index].end) index = i;
    groups.splice(index, 2, { start: groups[index].start, end: groups[index + 1].end, moments: [...groups[index].moments, ...groups[index + 1].moments] });
  }
  let rate = VERIFY.fps;
  while (tokensAt(groups, rate) > VERIFY.budget && rate > VERIFY.minimumFPS) rate = Math.max(VERIFY.minimumFPS, rate - 0.5);
  // Still too much at 2 fps: the lowest-priority clips go to the whole-match video.
  const spill = [];
  while (tokensAt(groups, rate) > VERIFY.budget * 0.8 && groups.length > 1) {
    const top = (g) => Math.max(...g.moments.map((m) => m.priority));
    let index = 0;
    groups.forEach((g, i) => { if (top(g) < top(groups[index])) index = i; });
    spill.push(...groups[index].moments);
    groups = groups.filter((_, i) => i !== index);
  }
  plan.clips = groups.map((g) => ({
    clip: { label: 'check', start: g.start, end: g.end, fps: rate },
    line: `Clip (${formatTimestamp(g.start)} to ${formatTimestamp(g.end)}): ${[...g.moments].sort((a, b) => a.time - b.time).map((m) => m.label).join('; ')}`,
  }));
  const left = Math.max(0, VERIFY.budget - tokensAt(groups, rate));
  if (spill.length) {
    plan.wholeMatchFPS = wholeMatchFPS(duration, left);
    plan.onWholeMatch = spill.sort((a, b) => a.time - b.time).map((m) => m.id);
  } else {
    plan.wholeMatchFPS = wholeMatch(left);
  }
  return plan;
}

export const isEmptyPlan = (plan) => !plan.findings.length && !plan.deaths.length && !plan.pairs.length;

/** The head coach's request parts: each clip after its line, then the whole match if needed. */
export function verificationParts(plan, uri, mimeType, range = null) {
  const parts = [];
  plan.clips.forEach((item, index) => {
    parts.push(part.text(`Clip ${index + 1} ${item.line.slice('Clip '.length)}`));
    parts.push(part.video(uri, mimeType, item.clip.fps, item.clip.start, item.clip.end));
  });
  if (plan.wholeMatchFPS != null) {
    parts.push(part.text(`The whole match at ${plan.wholeMatchFPS} frames per second, for the match story${plan.onWholeMatch.length ? ` and for the items that didn't fit as clips: ${plan.onWholeMatch.join(', ')}.` : '.'}`));
    // A recording that wasn't cut: only the match range of it.
    parts.push(part.video(uri, mimeType, plan.wholeMatchFPS, range ? range.start : null, range ? range.end : null));
  }
  return parts;
}
