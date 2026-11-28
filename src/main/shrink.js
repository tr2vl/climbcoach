// Makes a video that's over Gemini's 2 GB limit smaller on this PC, with nothing extra to install: the window
// decodes and encodes the picture again with Chromium's WebCodecs (the graphics card's video engine when it has
// one; transcode.js), at a bitrate that fits the limit, at most 1080p and at most 30 fps. This side reads the
// samples, copies the sound as it is and writes a fragmented MP4 like ClimbCoach's own recordings. Timestamps
// stay the same, so HUD times, the match range and clips still line up.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { UPLOAD_LIMIT_BYTES } from '../shared/upload.js';
import { AUDIO_TRACK, decoderCodec, fileReader, fragment, initSegment, readMovie, readSamples, VIDEO_TIMESCALE, VIDEO_TRACK } from './mp4.js';

export const SHRINK = {
  /** The new file aims at this share of the limit, so an encoder that overshoots its bitrate still fits. */
  targetShare: 0.85,
  maxBitrate: 4_000_000,
  minBitrate: 400_000,
  fps: 30,
  keyframeSeconds: 2,
  batchSeconds: 2,
};

export { canShrink } from '../shared/upload.js';

const even = (n) => Math.max(2, Math.floor(n / 2) * 2);

/**
 * The bitrate and picture size that keep a video of `duration` seconds under the limit, with its sound
 * (`audioBytes`, copied as it is): at most 4 Mbps; 1080p from 2.5 Mbps, 720p from 1.2 Mbps, 540p below.
 */
export function shrinkPlan({ duration, width, height, audioBytes = 0, limit = UPLOAD_LIMIT_BYTES }) {
  if (!(duration > 0) || !(width > 0) || !(height > 0)) throw new Error('ClimbCoach couldn\'t read the video\'s length or picture size.');
  const budget = limit * SHRINK.targetShare * 0.995 - audioBytes;
  const bitrate = Math.min(SHRINK.maxBitrate, Math.floor((budget * 8) / duration));
  if (bitrate < SHRINK.minBitrate) {
    throw new Error(`This video is ${Math.round(duration / 60)} minutes long, too long to fit Gemini's 2 GB limit even when made smaller. Record or cut just the match.`);
  }
  const lines = bitrate >= 2_500_000 ? 1080 : bitrate >= 1_200_000 ? 720 : 540;
  const scale = Math.min(1, lines / height, (lines * 16) / 9 / width);
  return { bitrate, width: even(width * scale), height: even(height * scale), fps: SHRINK.fps, keyframeSeconds: SHRINK.keyframeSeconds };
}

/** Writes the encoded picture one keyframe group at a time, with the original sound of the same stretch. */
export class FragmentWriter {
  constructor(handle, { reader, audio, width, height }) {
    Object.assign(this, { handle, reader, audio, width, height });
    this.group = [];
    this.avcC = null;
    this.sequence = 0;
    this.started = false;
    this.audioNext = 0;
    this.bytes = 0;
    this.frame = Math.round(VIDEO_TIMESCALE / SHRINK.fps);
  }

  /** Encoded chunks from the window: { data, chunks: [{ offset, size, timestamp (µs), key }], description }. */
  async add({ data, chunks = [], description = null }) {
    if (description && !this.avcC) this.avcC = Buffer.from(description);
    const bytes = data ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.alloc(0);
    for (const chunk of chunks) {
      const sample = { pts: Math.round((chunk.timestamp * VIDEO_TIMESCALE) / 1e6), key: Boolean(chunk.key), data: Buffer.from(bytes.subarray(chunk.offset, chunk.offset + chunk.size)) };
      if (sample.key && this.group.length) await this.#flush(sample.pts);
      if (!this.group.length && !sample.key) continue;
      this.group.push(sample);
    }
  }

  async finish() {
    if (this.group.length) await this.#flush(null);
    if (!this.started) throw new Error('The window encoded no picture.');
    return this.bytes;
  }

  async #write(buffers) {
    for (const buffer of buffers) {
      await this.handle.write(buffer);
      this.bytes += buffer.length;
    }
  }

  /** One fragment: the group (decode times are its presentation times in order) and the sound until `nextStart`. */
  async #flush(nextStart) {
    if (!this.started) {
      if (!this.avcC) throw new Error('The window\'s H.264 encoder gave no decoder settings.');
      await this.#write([initSegment({ width: this.width, height: this.height, avcC: this.avcC, audio: this.audio ? { timescale: this.audio.timescale, stsd: this.audio.stsd } : null })]);
      this.started = true;
    }
    const group = this.group;
    this.group = [];
    const dts = group.map((s) => s.pts).sort((a, b) => a - b);
    const end = nextStart ?? dts.at(-1) + this.frame;
    const video = group.map((s, i) => ({ size: s.data.length, key: s.key, ctsOffset: s.pts - dts[i], duration: Math.max(1, (i + 1 < dts.length ? dts[i + 1] : end) - dts[i]) }));
    const tracks = [{ id: VIDEO_TRACK, video: true, baseTime: dts[0], samples: video, data: group.map((s) => s.data) }];
    if (this.audio) {
      const until = nextStart == null ? Infinity : nextStart / VIDEO_TIMESCALE;
      const from = this.audioNext;
      while (this.audioNext < this.audio.samples.length && this.audio.samples[this.audioNext].dts / this.audio.timescale < until) this.audioNext += 1;
      const sound = this.audio.samples.slice(from, this.audioNext);
      if (sound.length) {
        const { data } = await readSamples(this.reader, sound);
        tracks.push({ id: AUDIO_TRACK, video: false, baseTime: sound[0].dts, samples: sound.map((s) => ({ duration: s.duration, size: s.size })), data: [data] });
      }
    }
    this.sequence += 1;
    await this.#write(fragment(this.sequence, tracks));
  }
}

async function replaceFile(from, to) {
  // Windows' virus scanner can hold a file it just saw being written; try again for a few seconds.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  }
}

function freeBytes(folder) {
  try {
    const stats = fs.statfsSync(folder);
    return stats.bavail * stats.bsize;
  } catch {
    return Infinity;
  }
}

function unusedPath(file) {
  if (!fs.existsSync(file)) return file;
  const ext = path.extname(file);
  for (let n = 2; ; n += 1) {
    const candidate = `${file.slice(0, -ext.length)} ${n}${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

export class Shrinker {
  constructor({ send }) {
    this.send = send;
    this.jobs = new Map();
  }

  /**
   * Makes the match's video fit Gemini's limit. A recording ClimbCoach made is replaced by the smaller one; a video
   * you imported stays as it is and gets a smaller copy in ClimbCoach's videos folder. Returns the video's new facts.
   */
  async forVideo(video, { videosFolder, progress = () => {}, signal = null }) {
    const owned = Boolean(video.isAppOwned);
    const base = path.basename(video.path, path.extname(video.path));
    const target = owned ? path.join(path.dirname(video.path), `${base}.mp4`) : unusedPath(path.join(videosFolder, `${base} (smaller).mp4`));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = path.join(path.dirname(target), `.shrinking-${crypto.randomUUID().slice(0, 8)}.mp4`);
    try {
      const facts = await this.shrink(video.path, temporary, { progress, signal });
      if (owned && path.normalize(target) !== path.normalize(video.path)) await fsp.rm(video.path, { force: true });
      await replaceFile(temporary, target);
      return { path: target, sizeBytes: facts.sizeBytes, width: facts.width, height: facts.height, isAppOwned: true, ...(owned ? {} : { originalPath: video.path }) };
    } finally {
      await fsp.rm(temporary, { force: true }).catch(() => {});
    }
  }

  /** Writes a smaller copy of `input` to `output`. */
  async shrink(input, output, { progress = () => {}, signal = null } = {}) {
    const reader = await fileReader(input);
    let handle = null;
    try {
      const { video, audio } = await readMovie(reader);
      if (!video?.samples.length) throw new Error('ClimbCoach found no picture in this video.');
      const codec = decoderCodec(video.entry);
      if (!codec) throw new Error(`ClimbCoach can make H.264 and HEVC videos smaller, not this one (${video.entry?.type ?? 'unknown format'}).`);
      const first = video.samples.findIndex((s) => s.key);
      if (first < 0) throw new Error('ClimbCoach found no keyframe in this video.');
      const samples = video.samples.slice(first);
      const last = samples.at(-1);
      const duration = (last.dts + last.duration - samples[0].dts) / video.timescale;
      // Sound from before the start (an edit list starts it later) isn't played, so it isn't kept.
      if (audio) audio.samples = audio.samples.filter((s) => s.dts >= 0);
      const audioBytes = audio ? audio.samples.reduce((sum, s) => sum + s.size, 0) : 0;
      const plan = shrinkPlan({ duration, width: video.entry.width, height: video.entry.height, audioBytes });
      const needed = UPLOAD_LIMIT_BYTES * SHRINK.targetShare + 200e6;
      if (freeBytes(path.dirname(output)) < needed) {
        throw new Error(`Making the video smaller needs about ${(needed / 1e9).toFixed(1)} GB of free disk space on the drive with ClimbCoach's videos.`);
      }
      handle = await fsp.open(output, 'w');
      const writer = new FragmentWriter(handle, { reader, audio, width: plan.width, height: plan.height });
      const id = crypto.randomUUID();
      await new Promise((resolve, reject) => {
        this.jobs.set(id, { reader, samples, next: 0, timescale: video.timescale, writer, writing: Promise.resolve(), progress, resolve, reject, stall: null });
        signal?.addEventListener('abort', () => this.#finish(id, Object.assign(new Error('Cancelled.'), { kind: 'cancelled' })));
        this.#watch(id);
        const sent = this.send('shrink:job', { id, codec, description: video.entry.config, width: video.entry.width, height: video.entry.height, target: plan });
        if (!sent) this.#finish(id, new Error('The ClimbCoach window is closed.'));
      });
      const sizeBytes = await writer.finish();
      await handle.close();
      handle = null;
      if (sizeBytes > UPLOAD_LIMIT_BYTES) throw new Error(`The smaller video is still ${(sizeBytes / 1024 ** 3).toFixed(1)} GB, over Gemini's 2 GB limit.`);
      progress(1);
      return { sizeBytes, width: plan.width, height: plan.height, bitrate: plan.bitrate };
    } finally {
      await handle?.close().catch(() => {});
      await reader.close();
    }
  }

  /** Gives up when the window stops asking for samples (it was closed or reloaded). */
  #watch(id) {
    const job = this.jobs.get(id);
    if (!job) return;
    clearTimeout(job.stall);
    job.stall = setTimeout(() => this.#finish(id, new Error('The window stopped making the video smaller.')), 120_000);
  }

  /** The next ~2 s of picture for the window: { data, samples: [{ offset, size, timestamp, duration (µs), key }], done }. */
  async read(id) {
    const job = this.jobs.get(id);
    if (!job) return { stop: true };
    this.#watch(id);
    const batch = [];
    const start = job.samples[job.next]?.dts ?? 0;
    while (job.next < job.samples.length) {
      const sample = job.samples[job.next];
      if (batch.length && (batch.length >= 300 || (sample.dts - start) / job.timescale >= SHRINK.batchSeconds)) break;
      batch.push(sample);
      job.next += 1;
    }
    const { data, offsets } = await readSamples(job.reader, batch);
    job.progress(Math.min(0.99, job.next / job.samples.length));
    const us = (t) => Math.round((t * 1e6) / job.timescale);
    return {
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      samples: batch.map((s, i) => ({ offset: offsets[i], size: s.size, timestamp: us(s.cts), duration: us(s.duration), key: s.key })),
      done: job.next >= job.samples.length,
    };
  }

  /** Encoded picture from the window; answers whether to keep going. */
  async write(id, payload) {
    const job = this.jobs.get(id);
    if (!job) return false;
    this.#watch(id);
    job.writing = job.writing.then(() => job.writer.add(payload));
    try {
      await job.writing;
    } catch (error) {
      this.#finish(id, error);
      return false;
    }
    return this.jobs.has(id);
  }

  async done(id, error) {
    const job = this.jobs.get(id);
    if (!job) return;
    await job.writing.catch(() => {});
    this.#finish(id, error ? new Error(error) : null);
  }

  #finish(id, error) {
    const job = this.jobs.get(id);
    if (!job) return;
    clearTimeout(job.stall);
    this.jobs.delete(id);
    if (error) job.reject(error); else job.resolve();
  }
}
