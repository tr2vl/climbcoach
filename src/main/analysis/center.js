// Runs analyses in the background, one at a time, keeps their progress, and queues reports for the
// best model's daily reset (port of AnalysisCenter and ReportModelPolicy).
import fs from 'node:fs';
import path from 'node:path';
import { gameMap } from '../../shared/catalog.js';
import { RUBRIC_VERSION } from '../../shared/rubric-text.js';
import { hero } from '../../shared/catalog.js';
import { swapInputs } from '../../shared/meta.js';
import { EVERYDAY_MODELS, habitBrief, recheckBrief } from '../../shared/training.js';
import { canShrink, UPLOAD_LIMIT_BYTES, uploadProblem } from '../../shared/upload.js';
import { GeminiEngine } from '../gemini/engine.js';
import { nextReset } from '../gemini/quota.js';
import { readJSON, writeJSON } from '../jsonfile.js';
import { runPipeline } from './pipeline.js';
import { ReportProgress, ResumableEngine, stoppedByGemini, stoppedMessage } from './progress.js';
import { PROMPT_VERSION } from './prompts.js';
import { hudDeaths, isVideoPartRefusal, requestsNeeded } from './specialists.js';

export const BEST_MODEL = 'gemini-4-hydrogen';

export class AnalysisCenter {
  /** @param {object} options.meta  the OverFast cache (kits and win rates); optional */
  constructor({ db, folder, keys, state, settings, meta = null, scanHUD = null, shrinkVideo = null, afterReport = () => {}, notify = () => {}, makeEngine = (options) => new GeminiEngine(options) }) {
    Object.assign(this, { db, keys, state, settings, meta, scanHUD, shrinkVideo, afterReport, notify, makeEngine });
    this.folder = folder ?? null;
    this.queueFile = folder ? path.join(folder, 'analysis-queue.json') : null;
    this.queue = this.queueFile ? readJSON(this.queueFile, []) : [];
    this.jobs = new Map();
    this.wake = null;
    this.pausedUntil = null;
  }

  /** True when Gemini 4 Hydrogen was chosen for every report in Settings (off unless switched on). */
  get bestOnly() {
    return this.settings.get().prefs?.reportsBestModelOnly ?? false;
  }

  /** The best model's free requests left today by our own count; null on a paid key (no daily limit). */
  requestsLeft() {
    const limit = this.state.limit(BEST_MODEL);
    if (!limit) return null;
    if (this.state.exhaustedUntil(BEST_MODEL)) return 0;
    return Math.max(0, limit.requestsPerDay - this.state.requestsToday(BEST_MODEL));
  }

  status() {
    return {
      jobs: Object.fromEntries([...this.jobs].map(([id, job]) => [id, { startedAt: job.startedAt, progress: job.progress }])),
      queue: this.queue, resumesAt: nextReset().toISOString(), requestsLeft: this.requestsLeft(), reportsLeft: this.#reportsLeft(),
      bestBusyUntil: this.bestBusyUntil()?.toISOString() ?? null, weakerFree: this.weakerModelFree(),
    };
  }

  /**
   * When the best model was too busy to answer, the time ClimbCoach asks it again. Null when it isn't left alone
   * right now, or when reports may use the weaker models anyway (they then take over by themselves).
   */
  bestBusyUntil(now = new Date()) {
    return this.bestOnly ? this.state.busyUntil(BEST_MODEL, now) : null;
  }

  /** True when at least one everyday model could take a report now: not busy, not at its daily limit. */
  weakerModelFree(now = new Date()) {
    return EVERYDAY_MODELS.some((model) => {
      if (this.state.busyUntil(model, now) || this.state.exhaustedUntil(model, now)) return false;
      const limit = this.state.limit(model);
      return !limit || this.state.requestsToday(model, now) < limit.requestsPerDay;
    });
  }

  #reportsLeft() {
    const left = this.requestsLeft();
    return left == null ? null : Math.floor(left / requestsNeeded('lean'));
  }

  #changed() {
    this.notify(this.status());
  }

  #saveQueue() {
    if (this.queueFile) writeJSON(this.queueFile, this.queue);
    this.#changed();
  }

  dequeue(matchID) {
    this.queue = this.queue.filter((q) => q.matchID !== matchID);
    this.#saveQueue();
  }

  #enqueue(matchID, mode) {
    if (!this.queue.some((q) => q.matchID === matchID)) this.queue.push({ matchID, mode, queuedAt: new Date().toISOString() });
    this.#saveQueue();
    this.#scheduleWake();
  }

  #scheduleWake() {
    clearTimeout(this.wake);
    if (!this.queue.length) return;
    const delay = Math.max(60_000, nextReset() - Date.now() + 60_000);
    this.wake = setTimeout(() => this.processQueue(), Math.min(delay, 2 ** 31 - 1));
  }

  /** Starts waiting reports, oldest first, while the best model has enough requests left today. */
  processQueue() {
    if (this.jobs.size || !this.queue.length) return;
    if (this.state.accountRefusedRecently() || (this.pausedUntil && this.pausedUntil > new Date())) return this.#scheduleWake();
    const next = this.queue[0];
    const match = this.db.match(next.matchID);
    if (!match?.video) {
      this.dequeue(next.matchID);
      return this.processQueue();
    }
    const left = this.requestsLeft();
    if (this.bestOnly && left != null && left < this.#requestsStillNeeded(next.matchID, next.mode)) return this.#scheduleWake();
    this.dequeue(next.matchID);
    try { this.start(next.matchID, { mode: next.mode }); } catch { /* shown on the match */ }
  }

  /** Starts the analysis, or queues it when the best model hasn't enough free requests left today. */
  start(matchID, { mode = 'lean', allowFallback = false } = {}) {
    if (this.jobs.has(matchID)) return { started: true };
    const key = this.keys.read('gemini');
    if (!key) throw new Error('Add your free Gemini API key in Settings first.');
    const match = this.db.match(matchID);
    if (!match?.video) throw new Error('Attach a video or record the match first.');
    if (!fs.existsSync(match.video.path)) throw new Error('The video file was moved or deleted. Locate it in the Video panel.');
    const reusable = this.db.reusableUpload(matchID);
    const sizeBytes = fs.statSync(match.video.path).size;
    // Over Gemini's 2 GB limit: an MP4 or MOV is made smaller on this PC first; anything else can't go.
    const shrink = !reusable && sizeBytes > UPLOAD_LIMIT_BYTES && canShrink(match.video.path);
    const problem = reusable ? null : uploadProblem({ path: match.video.path, sizeBytes });
    if (problem) throw new Error(problem);
    if (shrink && !this.shrinkVideo) throw new Error('Gemini takes videos up to 2 GB, and this one is bigger.');
    const bestOnly = this.bestOnly && !allowFallback;
    const left = this.requestsLeft();
    if (bestOnly && left != null && left < this.#requestsStillNeeded(matchID, mode)) {
      this.#enqueue(matchID, mode);
      return { queued: nextReset().toISOString() };
    }
    this.dequeue(matchID);
    const settings = this.settings.get();
    const context = this.#context(match, settings.profile);
    const controller = new AbortController();
    const job = { startedAt: new Date().toISOString(), progress: { step: shrink ? 'shrinking' : 'readingHUD', fraction: 0 }, controller };
    this.jobs.set(matchID, job);
    this.#changed();
    // Hydrogen only when it's chosen and no weaker model was asked for; Flash-Lite otherwise. Hydrogen's kept answers
    // aren't reused by a Flash-Lite report, so the report stays one model's.
    const models = bestOnly ? [BEST_MODEL] : EVERYDAY_MODELS;
    // Answers this report already got before it stopped are reused, so they aren't paid for twice.
    const kept = this.folder ? ReportProgress.forMatch(this.folder, matchID) : null;
    const gemini = this.makeEngine({ apiKey: key, models, state: this.state });
    const engine = kept ? new ResumableEngine(gemini, kept, models) : gemini;
    const progress = (value) => { job.progress = value; this.#changed(); };
    (async () => {
      try {
        if (shrink) {
          const smaller = await this.shrinkVideo(match.video, (fraction) => progress({ step: 'shrinking', fraction }), controller.signal);
          this.db.replaceVideoFile(matchID, smaller);
        }
        if (this.scanHUD) {
          const hints = await this.scanHUD(match, (fraction) => progress({ step: 'readingHUD', fraction }), controller.signal);
          if (hints) this.db.replaceHUDEvents(matchID, hints);
        }
        const scoreboard = match.screenshots?.at(-1)?.path ?? null;
        // The HUD's own deaths (read just now, or while recording), and the current kits of the heroes played.
        context.hudDeaths = hudDeaths(this.db.match(matchID).events ?? []);
        if (this.meta) context.heroKits = await this.meta.kitsFor(match.heroKeys ?? []).catch(() => ({}));
        const outcome = await runPipeline({
          engine, mode, context, video: this.db.match(matchID).video.path, remote: this.db.reusableUpload(matchID), hints: this.db.ocrHints(matchID),
          scoreboardImage: scoreboard, progress, signal: controller.signal, onUploaded: (remote) => this.db.keepUpload(matchID, remote),
          maxParts: this.state.videoPartLimit?.() ?? undefined,
        });
        outcome.rubricVersion = RUBRIC_VERSION;
        this.db.saveReport(matchID, outcome, { mode, startedAt: job.startedAt, profile: settings.profile, habitID: context.habit?.id ?? null,
          recheckID: context.recheck?.id ?? null, promptVersion: PROMPT_VERSION });
        kept?.clear();
        await this.afterReport(matchID);
      } catch (error) {
        if (error.kind === 'cancelled' || controller.signal.aborted) {
          // Cancelled by you: nothing to store.
        } else if (bestOnly && error.isDailyLimit) {
          // The best model ran out mid-report: wait for its reset instead of failing.
          this.pausedUntil = nextReset();
          this.#enqueue(matchID, mode);
        } else {
          // Gemini refused this many clips in one request: use its documented limit from now on.
          if (error.kind === 'badRequest' && isVideoPartRefusal(error.detailMessage)) this.state.lowerVideoPartLimit?.();
          // Kept answers only help when Gemini stopped taking requests; after any other failure one of them may be
          // the cause (an answer that didn't fit), so the next try asks again from the start.
          const done = kept?.count() ?? 0;
          if (!stoppedByGemini(error)) kept?.clear();
          const failure = stoppedByGemini(error) && done > 0 ? new Error(stoppedMessage(error, done)) : error;
          this.db.saveFailure(matchID, failure, { mode, startedAt: job.startedAt, promptVersion: PROMPT_VERSION });
        }
      } finally {
        this.jobs.delete(matchID);
        this.#changed();
        this.processQueue();
      }
    })();
    return { started: true };
  }

  /** Requests a report still has to make: those whose answers were kept from a try that stopped aren't made again. */
  #requestsStillNeeded(matchID, mode) {
    const done = this.folder ? ReportProgress.forMatch(this.folder, matchID).count() : 0;
    return Math.max(1, requestsNeeded(mode) - done);
  }

  cancel(matchID) {
    this.jobs.get(matchID)?.controller.abort();
  }

  /** What the prompts need about the match; the habit you train is checked in your own matches only. */
  #context(match, profile) {
    const video = match.video;
    const map = gameMap(match.mapKey);
    const range = video.range ?? null;
    return {
      inGameName: match.isReference ? '' : profile.inGameName ?? '', role: match.role, rank: match.rank, heroKeys: match.heroKeys ?? [],
      mapName: map?.name ?? null, mode: match.mode ?? null, result: match.result ?? 'unknown',
      duration: range ? range.end - range.start : video.durationSeconds, videoDuration: video.durationSeconds, range,
      hasAudio: video.hasAudio !== false, isLiveRecording: video.source === 'liveCapture', isReference: Boolean(match.isReference),
      habit: match.isReference ? null : habitBrief(this.db.data.habits, this.db.data.matches, match.playedAt),
      // Every 10 analysed matches a learned habit rides along to see whether it stuck.
      recheck: match.isReference ? null : recheckBrief(this.db.data.habits, this.db.data.matches, match),
      allyDeaths: [], enemyDeaths: [],
      swapInputs: match.isReference ? { pool: [], results: [], meta: [], kits: [] } : swapInputs({ match, profile, matches: this.db.data.matches,
        heroStats: this.db.data.heroStats ?? [], kits: this.meta?.kits?.kits ?? {}, heroRole: (key) => hero(key)?.role ?? null }),
    };
  }
}
