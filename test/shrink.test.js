// Making a video smaller for Gemini: the plan, reading normal and fragmented MP4s, and the fragmented MP4 the
// shrinker writes (read back by mp4.js and by trim.js, which cuts recordings). The encoding itself needs Chromium's
// WebCodecs and is checked in the app (CLIMBCOACH_SMOKE_SHRINK).
import assert from 'node:assert/strict';
import test from 'node:test';
import { box, bufferReader, decoderCodec, fullBox, initSegment, readMovie, readSamples, VIDEO_TIMESCALE } from '../src/main/mp4.js';
import { FragmentWriter, SHRINK, shrinkPlan } from '../src/main/shrink.js';
import { readFragment, readTracks } from '../src/main/trim.js';
import { canShrink, UPLOAD_LIMIT_BYTES, uploadNote, uploadProblem } from '../src/shared/upload.js';

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };

test('the plan fits the limit with room to spare, at most 1080p, 30 fps and 4 Mbps', () => {
  // The friend's case: about 52 minutes at 1440p.
  const plan = shrinkPlan({ duration: 52 * 60, width: 2560, height: 1440, audioBytes: 50e6 });
  assert.equal(plan.bitrate, SHRINK.maxBitrate);
  assert.deepEqual([plan.width, plan.height, plan.fps], [1920, 1080, 30]);
  assert.ok((plan.bitrate * 52 * 60) / 8 + 50e6 < UPLOAD_LIMIT_BYTES * SHRINK.targetShare);
  // Two hours: a lower bitrate and 720p.
  const long = shrinkPlan({ duration: 2 * 3600, width: 1920, height: 1080, audioBytes: 115e6 });
  assert.ok(long.bitrate < 2_500_000 && long.bitrate >= 1_200_000);
  assert.deepEqual([long.width, long.height], [1280, 720]);
  assert.ok((long.bitrate * 7200) / 8 + 115e6 <= UPLOAD_LIMIT_BYTES * SHRINK.targetShare);
  // An ultrawide screen keeps its shape; a small video isn't made bigger.
  assert.deepEqual(Object.values(shrinkPlan({ duration: 3000, width: 3440, height: 1440 })).slice(1, 3), [1920, 802]);
  assert.deepEqual(Object.values(shrinkPlan({ duration: 3000, width: 1280, height: 720 })).slice(1, 3), [1280, 720]);
  assert.throws(() => shrinkPlan({ duration: 12 * 3600, width: 1920, height: 1080 }), /too long to fit Gemini's 2 GB limit/);
});

test('big MP4 and MOV videos are made smaller; other formats get the reason', () => {
  assert.ok(canShrink('C:\\Videos\\ClimbCoach 2026-11-28 19-02.mp4') && canShrink('a.MOV') && !canShrink('a.webm') && !canShrink('a.mkv'));
  assert.equal(uploadProblem({ path: 'match.mp4', sizeBytes: 3.2 * 1024 ** 3 }), null);
  assert.match(uploadNote({ path: 'match.mp4', sizeBytes: 3.2 * 1024 ** 3 }), /3\.2 GB, over Gemini's 2 GB limit.*smaller copy/);
  assert.equal(uploadNote({ path: 'match.mp4', sizeBytes: 900e6 }), null);
  assert.match(uploadProblem({ path: 'match.webm', sizeBytes: UPLOAD_LIMIT_BYTES + 1 }), /up to 2 GB; this one is 2\.0 GB.*but not \.webm/);
  assert.doesNotMatch(uploadProblem({ path: 'match.webm', sizeBytes: UPLOAD_LIMIT_BYTES + 1 }), /record the match with ClimbCoach/);
});

test('codec strings for H.264 and HEVC', () => {
  assert.equal(decoderCodec({ type: 'avc1', config: Buffer.from([1, 0x64, 0x00, 0x28, 0xff]) }), 'avc1.640028');
  const hvcC = Buffer.from([1, 0x01, 0x60, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 93, 0xf0]);
  assert.equal(decoderCodec({ type: 'hvc1', config: hvcC }), 'hvc1.1.6.L93.B0');
  assert.equal(decoderCodec({ type: 'vp09', config: Buffer.alloc(8) }), null);
});

/** Collects what the writer writes. */
const sink = () => {
  const parts = [];
  return { parts, async write(buffer) { parts.push(Buffer.from(buffer)); }, bytes: () => Buffer.concat(parts) };
};

test('the shrinker writes a fragmented MP4 that reads back, with the sound copied as it was', async () => {
  // Sound: 2 s of 48 kHz AAC-like frames (1024 samples each) in a source file.
  const soundFrames = Array.from({ length: 94 }, (_, i) => Buffer.alloc(10 + (i % 7), i % 251));
  const source = Buffer.concat(soundFrames);
  let at = 0;
  const audioSamples = soundFrames.map((frame, i) => { const s = { offset: at, size: frame.length, dts: i * 1024, cts: i * 1024, duration: 1024, key: true }; at += frame.length; return s; });
  const stsd = fullBox('stsd', 0, 0, u32(1), box('mp4a', Buffer.alloc(28)));
  const audio = { timescale: 48000, stsd, samples: audioSamples };
  const out = sink();
  const writer = new FragmentWriter(out, { reader: bufferReader(source), audio, width: 1920, height: 1080 });
  // 60 frames at 30 fps with a keyframe every second, sent in two pieces like the window does.
  const frames = Array.from({ length: 60 }, (_, i) => ({ data: Buffer.alloc(100 + i, i), timestamp: Math.round((i * 1e6) / 30), key: i % 30 === 0 }));
  const send = async (list) => {
    const data = Buffer.concat(list.map((f) => f.data));
    let offset = 0;
    await writer.add({ data: new Uint8Array(data), description: Buffer.from([1, 0x64, 0, 0x28, 0xff, 0xe1]),
      chunks: list.map((f) => { const c = { offset, size: f.data.length, timestamp: f.timestamp, key: f.key }; offset += f.data.length; return c; }) });
  };
  await send(frames.slice(0, 25));
  await send(frames.slice(25));
  const bytes = await writer.finish();
  const file = out.bytes();
  assert.equal(bytes, file.length);

  const { video, audio: sound } = await readMovie(bufferReader(file));
  assert.equal(video.timescale, VIDEO_TIMESCALE);
  assert.deepEqual([video.entry.type, video.entry.width, video.entry.height, decoderCodec(video.entry)], ['avc1', 1920, 1080, 'avc1.640028']);
  assert.equal(video.samples.length, 60);
  assert.deepEqual(video.samples.map((s) => s.key), frames.map((f) => f.key));
  assert.deepEqual(video.samples.map((s) => s.cts), frames.map((f) => Math.round((f.timestamp * VIDEO_TIMESCALE) / 1e6)));
  const picture = await readSamples(bufferReader(file), video.samples);
  assert.ok(video.samples.every((s, i) => picture.data.subarray(picture.offsets[i], picture.offsets[i] + s.size).equals(frames[i].data)));
  // Every sound frame, once, in order, with its time.
  assert.equal(sound.samples.length, soundFrames.length);
  assert.deepEqual(sound.samples.map((s) => s.dts), audioSamples.map((s) => s.dts));
  const copied = await readSamples(bufferReader(file), sound.samples);
  assert.ok(copied.data.equals(source));
  assert.ok(file.includes(stsd));

  // trim.js reads it too: two fragments, each starting on a keyframe at 0 s and 1 s.
  const top = [];
  for (let p = 0; p < file.length; p += file.readUInt32BE(p)) top.push({ type: file.toString('latin1', p + 4, p + 8), at: p, size: file.readUInt32BE(p) });
  const moov = top.find((b) => b.type === 'moov');
  const tracks = readTracks(file.subarray(moov.at, moov.at + moov.size));
  const fragments = top.filter((b) => b.type === 'moof').map((b) => readFragment(file.subarray(b.at, b.at + b.size), tracks));
  assert.equal(fragments.length, 2);
  assert.deepEqual(fragments.map((f) => [f.tracks.get(1).keyframe, f.tracks.get(1).base / VIDEO_TIMESCALE]), [[true, 0], [true, 1]]);
});

/** A normal MP4 with five video samples in two chunks (sizes 10..14, 1/30 s each, keyframes 1 and 4, composition offsets). */
function normalMovie({ edits = null } = {}) {
  const mdat = box('mdat', ...[10, 11, 12, 13, 14].map((n) => Buffer.alloc(n, n)));
  const avcC = box('avcC', Buffer.from([1, 0x4d, 0x40, 0x1f, 0xff, 0xe1]));
  const avc1 = box('avc1', Buffer.alloc(24), u16(1280), u16(720), Buffer.alloc(50), avcC);
  const stbl = box('stbl', fullBox('stsd', 0, 0, u32(1), avc1),
    fullBox('stts', 0, 0, u32(1), u32(5), u32(3000)),
    fullBox('ctts', 0, 0, u32(2), u32(1), u32(6000), u32(4), u32(3000)),
    fullBox('stss', 0, 0, u32(2), u32(1), u32(4)),
    fullBox('stsz', 0, 0, u32(0), u32(5), ...[10, 11, 12, 13, 14].map(u32)),
    fullBox('stsc', 0, 0, u32(2), u32(1), u32(3), u32(1), u32(2), u32(2), u32(1)),
    fullBox('stco', 0, 0, u32(2), u32(8), u32(8 + 33)));
  const edts = edits ? [box('edts', fullBox('elst', 0, 0, u32(edits.length), ...edits.flatMap(([duration, mediaTime]) => {
    const time = Buffer.alloc(4); time.writeInt32BE(mediaTime); return [u32(duration), time, u16(1), u16(0)]; })))] : [];
  const trak = box('trak', fullBox('tkhd', 0, 3, Buffer.alloc(8), u32(7), Buffer.alloc(68)), ...edts,
    box('mdia', fullBox('mdhd', 0, 0, Buffer.alloc(8), u32(90000), Buffer.alloc(8)), fullBox('hdlr', 0, 0, u32(0), Buffer.from('vide'), Buffer.alloc(13)),
      box('minf', stbl)));
  const mvhd = fullBox('mvhd', 0, 0, Buffer.alloc(8), u32(1000), Buffer.alloc(84));
  return Buffer.concat([mdat, box('moov', mvhd, trak)]);
}

test('edit lists move the sample times to when they are played', async () => {
  // The track starts 6000 ticks in (like the Mac's recordings start the picture later)...
  const late = await readMovie(bufferReader(normalMovie({ edits: [[1000, 6000]] })));
  assert.deepEqual(late.video.samples.map((s) => [s.dts, s.cts]), [[-6000, 0], [-3000, 0], [0, 3000], [3000, 6000], [6000, 9000]]);
  // ...or after half a second of nothing (an empty edit, in the movie's 1000 ticks a second).
  const after = await readMovie(bufferReader(normalMovie({ edits: [[500, -1], [1000, 0]] })));
  assert.deepEqual(after.video.samples.map((s) => s.cts), [51000, 51000, 54000, 57000, 60000]);
});

test('a normal MP4 is read from its sample tables, with B-frame times', async () => {
  const file = normalMovie();
  const { video, audio } = await readMovie(bufferReader(file));
  assert.equal(audio, null);
  assert.equal(video.id, 7);
  assert.deepEqual([video.entry.width, video.entry.height, decoderCodec(video.entry)], [1280, 720, 'avc1.4d401f']);
  assert.deepEqual(video.samples.map((s) => [s.offset, s.size, s.dts, s.cts, s.key]), [
    [8, 10, 0, 6000, true], [18, 11, 3000, 6000, false], [29, 12, 6000, 9000, false], [41, 13, 9000, 12000, true], [54, 14, 12000, 15000, false]]);
});

test('the start of the file names the video and keeps the sound description', () => {
  const stsd = fullBox('stsd', 0, 0, u32(1), box('Opus', Buffer.alloc(28)));
  const head = initSegment({ width: 1280, height: 720, avcC: Buffer.from([1, 0x64, 0, 0x1f]), audio: { timescale: 48000, stsd } });
  assert.equal(head.toString('latin1', 4, 8), 'ftyp');
  assert.ok(head.includes(stsd) && head.includes(Buffer.from('mvex')));
});

test('a recording ClimbCoach made is replaced; your own video stays and gets a smaller copy', async () => {
  const { Shrinker } = await import('../src/main/shrink.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-forvideo-'));
  try {
    const shrinker = new Shrinker({ send: () => true });
    shrinker.shrink = async (input, output) => { fs.writeFileSync(output, `small ${path.basename(input)}`); return { sizeBytes: 9, width: 1920, height: 1080 }; };
    const videos = path.join(folder, 'videos');
    const recording = path.join(videos, 'ClimbCoach 2026-11-28 19-02.mp4');
    fs.mkdirSync(videos);
    fs.writeFileSync(recording, 'big');
    const owned = await shrinker.forVideo({ path: recording, isAppOwned: true }, { videosFolder: videos });
    assert.equal(owned.path, recording);
    assert.equal(fs.readFileSync(recording, 'utf8'), 'small ClimbCoach 2026-11-28 19-02.mp4');
    assert.equal(owned.originalPath, undefined);

    const mine = path.join(folder, 'OBS 2026-11-28.mov');
    fs.writeFileSync(mine, 'big');
    const copy = await shrinker.forVideo({ path: mine, isAppOwned: false }, { videosFolder: videos });
    assert.equal(copy.path, path.join(videos, 'OBS 2026-11-28 (smaller).mp4'));
    assert.deepEqual([copy.isAppOwned, copy.originalPath, fs.readFileSync(mine, 'utf8')], [true, mine, 'big']);
    // Nothing half-written is left behind, also when it fails.
    shrinker.shrink = async (input, output) => { fs.writeFileSync(output, 'part'); throw new Error('stopped'); };
    await assert.rejects(shrinker.forVideo({ path: mine, isAppOwned: false }, { videosFolder: videos }), /stopped/);
    assert.deepEqual(fs.readdirSync(videos).sort(), ['ClimbCoach 2026-11-28 19-02.mp4', 'OBS 2026-11-28 (smaller).mp4']);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
