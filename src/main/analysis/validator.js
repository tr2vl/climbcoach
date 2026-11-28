// Enforces the rubric mechanically on the AI's output: evidence and timestamps, score caps, banned
// phrases, strengths, the 3 costliest mistakes and the head coach's video checks (port of ReportValidator).
import { CATEGORIES, bannedPhrases, categoryName, confidenceRank, formatTimestamp, overallScore, parseTimestamp, STRENGTH_MOMENTS } from '../../shared/rubric.js';
import { validateStory, validateSwap } from './story.js';
import { deathID, findingID, isEmptyPlan } from './verification.js';

export const MAXIMUM_HABIT_CHECKS = 15;
/** Evidence timestamps closer together than this are the same moment, not independent evidence. */
export const INDEPENDENT_GAP = 5;
/** A time in the summary must be this close to a kept finding, death or habit check. */
export const SUMMARY_TOLERANCE = 2;
export const RECHECK_TAG = 'recheck';

export class ReportValidator {
  /**
   * @param {object|null} plan what the head coach had to check on video (null: it worked from the text alone)
   * @param {object|null} story for the match story and swap advice: { timeline, facts, pool, enemySightings }
   */
  constructor({ videoDuration, role, assessable = new Set(CATEGORIES), plan = null, story = null }) {
    this.videoDuration = videoDuration;
    this.role = role;
    this.assessable = assessable;
    this.plan = plan && !isEmptyPlan(plan) ? plan : null;
    this.story = story;
  }

  seconds(timestamp) {
    const value = parseTimestamp(timestamp);
    return value != null && value <= this.videoDuration + 1 ? value : null;
  }

  validate(merged, verdict) {
    const issues = [];
    const corrected = (message) => issues.push({ severity: 'corrected', message });
    const checks = this.videoChecks(verdict, issues);
    const losers = this.pairLosers(verdict, issues);
    const categories = CATEGORIES.map((category) => this.#category(category, merged, corrected));
    const scores = Object.fromEntries(categories.filter((c) => c.score != null).map((c) => [c.category, c.score]));
    const { findings, indexMap } = this.#findings(merged.findings, verdict, checks, losers, corrected);
    const deaths = [];
    merged.deaths.forEach((death, index) => {
      if (this.seconds(death.timestamp) == null || bannedPhrases(death.whatToDoInstead).length) {
        corrected(`Death review at "${death.timestamp}" dropped: invalid timestamp or banned phrase.`);
        return;
      }
      const kept = { ...death };
      const check = checks.get(deathID(index));
      if (check) {
        kept.check = check;
        if (check.verdict === 'rejected') {
          corrected(`Death review at "${death.timestamp}" dropped: rejected on video (${check.saw}).`);
          return;
        }
        if (check.verdict === 'unclear') kept.confidence = 'low';
      }
      deaths.push(kept);
    });
    const topMistakes = this.#topMistakes(verdict.topMistakes.map((i) => indexMap.get(i)).filter((i) => i != null), findings, corrected);
    const strengths = this.#strengths(verdict.strengths.map((i) => indexMap.get(i)).filter((i) => i != null), findings);
    const habitChecks = this.habitChecks(merged.habitChecks ?? [], issues);
    const keptTimes = [...findings, ...deaths, ...habitChecks].map((x) => this.seconds(x.timestamp)).filter((t) => t != null);
    this.#checkVerdictText(verdict, keptTimes, issues);
    const report = {
      categories, findings, deaths, summary: verdict.summary, topMistakes, strengths, drill: verdict.drill,
      overallScore: overallScore(scores, this.role), habitChecks, matchStory: null, swap: null,
    };
    if (this.story) {
      if (verdict.matchStory) report.matchStory = validateStory(verdict.matchStory, { ...this.story, duration: this.videoDuration }, issues);
      const moments = [...findings, ...deaths].map((x) => this.seconds(x.timestamp)).filter((t) => t != null).concat(this.story.enemySightings ?? []);
      if (verdict.swap) report.swap = validateSwap(verdict.swap, { pool: this.story.pool ?? [], moments, duration: this.videoDuration }, issues);
    }
    return { report, issues };
  }

  /** The head coach's verdicts by item id. Every item it had to check needs one, or the answer is redone. */
  videoChecks(verdict, issues) {
    const checks = new Map();
    if (!this.plan) return checks;
    for (const item of verdict.verifications ?? []) {
      const id = String(item.id ?? '').trim().toUpperCase();
      if (!checks.has(id)) checks.set(id, { verdict: item.verdict, saw: item.saw ?? '' });
    }
    const needed = [...this.plan.findings.map(findingID), ...this.plan.deaths.map(deathID)];
    const missing = needed.filter((id) => !checks.has(id));
    if (missing.length) issues.push({ severity: 'fatal', message: `No video verdict for ${missing.join(', ')}. Give a verification for every item named before a clip.` });
    return new Map([...checks].filter(([id]) => needed.includes(id)));
  }

  /** Findings the video doesn't support in a close pair from different specialists, with the reason. */
  pairLosers(verdict, issues) {
    const losers = new Map();
    if (!this.plan?.pairs.length) return losers;
    const missing = [];
    for (const pair of this.plan.pairs) {
      const ruling = (verdict.pairRulings ?? []).find((r) => String(r.pair ?? '').trim().toUpperCase() === pair.id);
      if (!ruling) { missing.push(pair.id); continue; }
      const supported = String(ruling.supported ?? '').trim().toUpperCase();
      if (supported === findingID(pair.first)) losers.set(pair.second, `the video supports ${findingID(pair.first)} instead (${ruling.reason})`);
      else if (supported === findingID(pair.second)) losers.set(pair.first, `the video supports ${findingID(pair.second)} instead (${ruling.reason})`);
    }
    if (missing.length) issues.push({ severity: 'fatal', message: `No ruling for the pairs ${missing.join(', ')}. Say which finding the video supports, or both.` });
    return losers;
  }

  /** How many timestamps are independent pieces of evidence: ones at least 5 s apart. */
  independentCount(timestamps) {
    let count = 0;
    let last = null;
    for (const time of timestamps.map((t) => this.seconds(t)).filter((t) => t != null).sort((a, b) => a - b)) {
      if (last == null || time - last >= INDEPENDENT_GAP) { count += 1; last = time; }
    }
    return count;
  }

  /** Times in the summary ("2:15") that aren't within 2 s of a kept finding, death or habit check. */
  uncitedTimes(summary, keptTimes) {
    return [...String(summary ?? '').matchAll(/(?<![\d:])\d{1,2}:\d{2}(?![\d:])/g)].map((m) => m[0])
      .filter((text) => { const time = parseTimestamp(text); return time != null && !keptTimes.some((k) => Math.abs(k - time) <= SUMMARY_TOLERANCE); });
  }

  /** Habit checks need a valid time and visible evidence; two within 4 s are the same moment. */
  habitChecks(checks, issues) {
    const kept = [];
    for (const check of checks) {
      const time = this.seconds(check.timestamp);
      if (time == null || !String(check.evidence ?? '').trim() || bannedPhrases(check.evidence).length) {
        issues.push({ severity: 'corrected', message: `Habit check at "${check.timestamp}" dropped: no valid time or evidence.` });
        continue;
      }
      if (kept.some((k) => Math.abs(k.time - time) < 4 && (k.check.habit === RECHECK_TAG) === (check.habit === RECHECK_TAG))) continue;
      kept.push({ time, check: { ...check, timestamp: formatTimestamp(time) } });
    }
    return kept.sort((a, b) => a.time - b.time).slice(0, MAXIMUM_HABIT_CHECKS).map((k) => k.check);
  }

  #category(category, merged, corrected) {
    const matches = merged.categories.filter((c) => c.category === category);
    if (matches.length > 1) corrected(`${categoryName(category)} was scored twice; kept the first.`);
    if (!matches.length) return { category, score: null, confidence: 'low', rationale: 'Not assessed.', evidence: [] };
    const assessment = { ...matches[0] };
    const independent = this.independentCount(assessment.evidence);
    const downgrade = (reason) => { corrected(`${categoryName(category)}: ${reason}`); assessment.score = null; };
    const score = assessment.score;
    if (score != null) {
      if (!this.assessable.has(category)) downgrade('the footage can\'t support this category, set to not assessable.');
      else if (score < 1 || score > 10) downgrade(`score ${score} is outside 1–10, set to not assessable.`);
      else if (independent < 2) downgrade('fewer than 2 evidence timestamps at least 5 s apart, set to not assessable.');
      else if (bannedPhrases(assessment.rationale).length) downgrade('rationale contains a banned phrase, set to not assessable.');
      else if (score >= 7 && independent < 3) {
        corrected(`${categoryName(category)}: ${score} needs ≥ 3 timestamps, capped at 6.`);
        assessment.score = 6;
      }
    }
    return assessment;
  }

  #findings(findings, verdict, checks, losers, corrected) {
    const contradicted = new Set((verdict.contradictions ?? []).map((c) => c.droppedFinding));
    const basicReason = (index) => {
      const f = findings[index];
      const check = checks.get(findingID(index));
      if (check?.verdict === 'rejected') return `rejected on video (${check.saw})`;
      if (losers.has(index)) return losers.get(index);
      if (contradicted.has(index)) return 'contradicted by another specialist';
      if (this.seconds(f.timestamp) == null) return 'no valid timestamp';
      if (!String(f.evidence ?? '').trim()) return 'no evidence';
      if (bannedPhrases(`${f.evidence} ${f.fix ?? ''}`).length) return 'banned phrase';
      if (f.kind === 'strength' && f.confidence === 'low') return 'low-confidence strength';
      if (f.kind === 'strength' && !this.assessable.has(f.category)) return 'strength in a category the footage can\'t support';
      return null;
    };
    const strengthMoments = new Map();
    findings.forEach((f, index) => {
      if (f.kind === 'strength' && basicReason(index) == null) strengthMoments.set(f.category, (strengthMoments.get(f.category) ?? 0) + 1);
    });
    const kept = [];
    const indexMap = new Map();
    findings.forEach((finding, index) => {
      const reason = basicReason(index) ?? (finding.kind === 'strength' && (strengthMoments.get(finding.category) ?? 0) < STRENGTH_MOMENTS
        ? `a strength needs ${STRENGTH_MOMENTS} or more medium- or high-confidence moments in its category` : null);
      if (reason) {
        corrected(`${categoryName(finding.category)} finding at "${finding.timestamp}" dropped: ${reason}.`);
        return;
      }
      indexMap.set(index, kept.length);
      const clean = { ...finding, impact: Math.min(Math.max(finding.impact, 1), 5) };
      const check = checks.get(findingID(index));
      if (check) {
        clean.check = check;
        if (check.verdict === 'unclear') clean.confidence = 'low';
      }
      kept.push(clean);
    });
    return { findings: kept, indexMap };
  }

  /** Higher impact first, then higher confidence. */
  static #byWeight(findings) {
    return (a, b) => (findings[b].impact - findings[a].impact) || (confidenceRank(findings[b].confidence) - confidenceRank(findings[a].confidence));
  }

  /** Ranked by impact; ties keep the coach's order. */
  static #rank(list, findings) {
    return list.map((index, order) => ({ index, order }))
      .sort((a, b) => (findings[b.index].impact - findings[a.index].impact) || (a.order - b.order))
      .map((x) => x.index);
  }

  #strengths(picks, findings) {
    const chosen = [];
    for (const pick of picks) if (findings[pick].kind === 'strength' && !chosen.includes(pick)) chosen.push(pick);
    const rest = findings.map((_, i) => i).filter((i) => findings[i].kind === 'strength' && !chosen.includes(i)).sort(ReportValidator.#byWeight(findings));
    return ReportValidator.#rank([...chosen, ...rest].slice(0, 3), findings);
  }

  /** When the head coach checked the video, only mistakes it confirmed qualify. */
  #topMistakes(picks, findings, corrected) {
    const eligible = (i) => findings[i].kind === 'mistake' && findings[i].confidence !== 'low' && (!this.plan || findings[i].check?.verdict === 'confirmed');
    const chosen = [];
    for (const pick of picks) {
      if (chosen.includes(pick)) continue;
      if (eligible(pick)) chosen.push(pick);
      else corrected(`Top mistake at "${findings[pick].timestamp}" removed: ${this.plan ? 'not confirmed on video, low confidence or not a mistake.' : 'low confidence or not a mistake.'}`);
    }
    const rest = findings.map((_, i) => i).filter((i) => eligible(i) && !chosen.includes(i)).sort(ReportValidator.#byWeight(findings));
    return ReportValidator.#rank([...chosen, ...rest].slice(0, 3), findings);
  }

  #checkVerdictText(verdict, keptTimes, issues) {
    const uncited = this.uncitedTimes(verdict.summary, keptTimes);
    if (uncited.length) {
      issues.push({ severity: 'fatal', message: `The summary cites ${uncited.join(', ')}, which isn't within 2 s of a finding or death that was kept. Cite only kept moments.` });
    }
    const text = [verdict.summary, verdict.drill?.title, ...(verdict.drill?.steps ?? [])].join('\n');
    const banned = bannedPhrases(text);
    if (banned.length) issues.push({ severity: 'fatal', message: `Summary or drill uses banned phrases: ${banned.join(', ')}.` });
    if (!String(verdict.summary ?? '').trim()) issues.push({ severity: 'fatal', message: 'The summary is empty.' });
    if (!String(verdict.drill?.title ?? '').trim() || !verdict.drill?.steps?.length) issues.push({ severity: 'fatal', message: 'The drill is missing.' });
  }
}
