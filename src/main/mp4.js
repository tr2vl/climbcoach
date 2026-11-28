// Reading and writing MP4 files without decoding them, for making a video that's too big for Gemini smaller
// (shrink.js). Reads the samples of a normal MP4 or MOV (OBS, NVIDIA, QuickTime) and of a fragmented one
// (ClimbCoach's own recordings), and writes a fragmented MP4 like ClimbCoach's recordings: H.264 video and the
// original sound copied as it is. Edit lists (where a player starts each track) are applied to the sample times, so
// the new file shows the same picture at the same time as the old one, in sync with the sound.
import fsp from 'node:fs/promises';

// ---------- Reading ----------

/** The boxes in buf[start, end): { type, at, size, body }. */
function boxesIn(buf, start, end) {
  const list = [];
  let at = start;
  while (at + 8 <= end) {
    let size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    let header = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(at + 8)); header = 16; } else if (size === 0) size = end - at;
    if (size < header || at + size > end) break;
    list.push({ type, at, size, body: at + header });
    at += size;
  }
  return list;
}

const childrenOf = (buf, box, type) => boxesIn(buf, box.body, box.at + box.size).filter((b) => b.type === type);
const child = (buf, box, type) => childrenOf(buf, box, type)[0] ?? null;
const pathTo = (buf, box, ...types) => types.reduce((found, type) => (found ? child(buf, found, type) : null), box);

/** A file read in pieces: { size, read(position, length) → Buffer | null, close() }. */
export async function fileReader(file) {
  const handle = await fsp.open(file, 'r');
  const { size } = await handle.stat();
  return {
    size,
    async read(position, length, into = Buffer.alloc(length), at = 0) {
      const { bytesRead } = await handle.read(into, at, length, position);
      return bytesRead === length ? into : null;
    },
    close: () => handle.close().catch(() => {}),
  };
}

/** The same for a file already in memory (tests). */
export function bufferReader(buf) {
  return {
    size: buf.length,
    async read(position, length, into = Buffer.alloc(length), at = 0) {
      if (position + length > buf.length) return null;
      buf.copy(into, at, position, position + length);
      return into;
    },
    close: async () => {},
  };
}

/** The top-level boxes, stopping at one cut off at the end (a recording that didn't finish). */
async function topLevel(reader) {
  const list = [];
  let at = 0;
  while (at + 8 <= reader.size) {
    const head = await reader.read(at, Math.min(16, reader.size - at));
    if (!head) break;
    let size = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    if (size === 1 && head.length >= 16) size = Number(head.readBigUInt64BE(8)); else if (size === 0) size = reader.size - at;
    if (size < 8 || at + size > reader.size) break;
    list.push({ type, at, size });
    at += size;
  }
  return list;
}

const VISUAL = new Set(['avc1', 'avc3', 'hvc1', 'hev1']);

/** The first sample description: its type, the picture size and the decoder settings (avcC / hvcC). */
function sampleEntry(buf, stsd) {
  const entry = boxesIn(buf, stsd.body + 8, stsd.at + stsd.size)[0];
  if (!entry) return null;
  if (!VISUAL.has(entry.type)) return { type: entry.type, width: 0, height: 0, config: null };
  const config = boxesIn(buf, entry.body + 78, entry.at + entry.size).find((b) => b.type === 'avcC' || b.type === 'hvcC');
  return {
    type: entry.type, width: buf.readUInt16BE(entry.body + 24), height: buf.readUInt16BE(entry.body + 26),
    config: config ? Buffer.from(buf.subarray(config.body, config.at + config.size)) : null,
  };
}

/** The samples of a normal (not fragmented) track from its sample tables, in decode order. */
function tableSamples(buf, stbl) {
  const table = (type) => child(buf, stbl, type);
  const stsz = table('stsz');
  if (!stsz) return [];
  const fixed = buf.readUInt32BE(stsz.body + 4);
  const count = buf.readUInt32BE(stsz.body + 8);
  if (!count) return [];
  const sizes = Array.from({ length: count }, (_, i) => (fixed || buf.readUInt32BE(stsz.body + 12 + i * 4)));

  const durations = [];
  const stts = table('stts');
  for (let e = 0, n = stts ? buf.readUInt32BE(stts.body + 4) : 0; e < n && durations.length < count; e += 1) {
    const repeat = buf.readUInt32BE(stts.body + 8 + e * 8);
    const delta = buf.readUInt32BE(stts.body + 12 + e * 8);
    for (let i = 0; i < repeat && durations.length < count; i += 1) durations.push(delta);
  }
  while (durations.length < count) durations.push(durations.at(-1) ?? 0);

  const offsetsCT = new Array(count).fill(0);
  const ctts = table('ctts');
  if (ctts) {
    const signed = buf[ctts.body] === 1;
    let index = 0;
    for (let e = 0, n = buf.readUInt32BE(ctts.body + 4); e < n && index < count; e += 1) {
      const repeat = buf.readUInt32BE(ctts.body + 8 + e * 8);
      const offset = signed ? buf.readInt32BE(ctts.body + 12 + e * 8) : buf.readUInt32BE(ctts.body + 12 + e * 8);
      for (let i = 0; i < repeat && index < count; i += 1) offsetsCT[index++] = offset;
    }
  }

  const stss = table('stss');
  const sync = stss ? new Set(Array.from({ length: buf.readUInt32BE(stss.body + 4) }, (_, i) => buf.readUInt32BE(stss.body + 8 + i * 4) - 1)) : null;

  const stco = table('stco');
  const co64 = table('co64');
  const chunkOffsets = stco ? Array.from({ length: buf.readUInt32BE(stco.body + 4) }, (_, i) => buf.readUInt32BE(stco.body + 8 + i * 4))
    : co64 ? Array.from({ length: buf.readUInt32BE(co64.body + 4) }, (_, i) => Number(buf.readBigUInt64BE(co64.body + 8 + i * 8))) : [];
  const stsc = table('stsc');
  const runs = stsc ? Array.from({ length: buf.readUInt32BE(stsc.body + 4) }, (_, i) => ({
    firstChunk: buf.readUInt32BE(stsc.body + 8 + i * 12) - 1, perChunk: buf.readUInt32BE(stsc.body + 12 + i * 12) })) : [];

  const samples = [];
  let dts = 0;
  for (let r = 0; r < runs.length && samples.length < count; r += 1) {
    const lastChunk = r + 1 < runs.length ? runs[r + 1].firstChunk : chunkOffsets.length;
    for (let c = runs[r].firstChunk; c < lastChunk && samples.length < count; c += 1) {
      let offset = chunkOffsets[c];
      for (let i = 0; i < runs[r].perChunk && samples.length < count; i += 1) {
        const index = samples.length;
        samples.push({ offset, size: sizes[index], dts, cts: dts + offsetsCT[index], duration: durations[index], key: sync ? sync.has(index) : true });
        offset += sizes[index];
        dts += durations[index];
      }
    }
  }
  return samples;
}

/** Adds the samples of one fragment (moof read into `moof`, found at `moofAt` in the file) to its tracks. */
function addFragment(moof, moofAt, tracks) {
  const root = { at: 0, size: moof.length, body: 8 };
  let nextBase = moofAt;
  for (const traf of childrenOf(moof, root, 'traf')) {
    const tfhd = child(moof, traf, 'tfhd');
    if (!tfhd) continue;
    const flags = moof.readUInt32BE(tfhd.body) & 0xffffff;
    const track = tracks.find((t) => t.id === moof.readUInt32BE(tfhd.body + 4));
    if (!track) continue;
    let p = tfhd.body + 8;
    let base = moofAt;
    if (flags & 0x1) { base = Number(moof.readBigUInt64BE(p)); p += 8; } else if (!(flags & 0x20000)) base = nextBase;
    if (flags & 0x2) p += 4;
    const defaultDuration = flags & 0x8 ? moof.readUInt32BE(p) : track.defaults.duration;
    if (flags & 0x8) p += 4;
    const defaultSize = flags & 0x10 ? moof.readUInt32BE(p) : track.defaults.size;
    if (flags & 0x10) p += 4;
    const defaultFlags = flags & 0x20 ? moof.readUInt32BE(p) : track.defaults.flags;
    const tfdt = child(moof, traf, 'tfdt');
    let dts = tfdt ? (moof[tfdt.body] === 1 ? Number(moof.readBigUInt64BE(tfdt.body + 4)) : moof.readUInt32BE(tfdt.body + 4)) : track.nextDts;
    let offset = base;
    for (const trun of childrenOf(moof, traf, 'trun')) {
      const version = moof[trun.body];
      const runFlags = moof.readUInt32BE(trun.body) & 0xffffff;
      const count = moof.readUInt32BE(trun.body + 4);
      let q = trun.body + 8;
      if (runFlags & 0x1) { offset = base + moof.readInt32BE(q); q += 4; }
      let firstFlags = null;
      if (runFlags & 0x4) { firstFlags = moof.readUInt32BE(q); q += 4; }
      for (let i = 0; i < count; i += 1) {
        const duration = runFlags & 0x100 ? moof.readUInt32BE((q += 4) - 4) : defaultDuration;
        const size = runFlags & 0x200 ? moof.readUInt32BE((q += 4) - 4) : defaultSize;
        let sampleFlags = runFlags & 0x400 ? moof.readUInt32BE((q += 4) - 4) : defaultFlags;
        if (i === 0 && firstFlags != null) sampleFlags = firstFlags;
        let ct = 0;
        if (runFlags & 0x800) { ct = version === 1 ? moof.readInt32BE(q) : moof.readUInt32BE(q); q += 4; }
        track.samples.push({ offset, size, dts, cts: dts + ct, duration, key: track.kind !== 'vide' || ((sampleFlags >>> 16) & 1) === 0 });
        offset += size;
        dts += duration;
      }
    }
    track.nextDts = dts;
    nextBase = offset;
  }
}

/**
 * Where the track's edit list starts playing it, in the track's timescale: the first edit's media time minus any
 * empty edit before it (the Mac's recordings start the picture 1.7 s in, for example). 0 without an edit list.
 */
function editShift(buf, trak, movieTimescale, timescale) {
  const elst = pathTo(buf, trak, 'edts', 'elst');
  if (!elst) return 0;
  const version = buf[elst.body];
  let empty = 0;
  for (let i = 0, p = elst.body + 8, n = buf.readUInt32BE(elst.body + 4); i < n; i += 1, p += version === 1 ? 20 : 12) {
    const duration = version === 1 ? Number(buf.readBigUInt64BE(p)) : buf.readUInt32BE(p);
    const mediaTime = version === 1 ? Number(buf.readBigInt64BE(p + 8)) : buf.readInt32BE(p + 4);
    if (mediaTime === -1) { empty += duration; continue; }
    return mediaTime - Math.round((empty * timescale) / (movieTimescale || timescale));
  }
  return 0;
}

/**
 * The first video and sound track of an MP4 or MOV: { video, audio } with each track's id, kind, timescale,
 * sample description (entry, and the whole stsd box to copy) and samples in decode order
 * ({ offset, size, dts, cts, duration, key }, times in the track's timescale, as played: edit lists applied, so times
 * before the start are negative).
 */
export async function readMovie(reader) {
  const top = await topLevel(reader);
  const moovBox = top.find((b) => b.type === 'moov');
  if (!moovBox) throw new Error('This isn\'t an MP4 or MOV video ClimbCoach can read.');
  const moov = await reader.read(moovBox.at, moovBox.size);
  const root = { at: 0, size: moov.length, body: 8 };
  const mvhd = child(moov, root, 'mvhd');
  const movieTimescale = mvhd ? moov.readUInt32BE(mvhd.body + (moov[mvhd.body] === 1 ? 20 : 12)) : 0;
  const tracks = [];
  for (const trak of childrenOf(moov, root, 'trak')) {
    const tkhd = child(moov, trak, 'tkhd');
    const mdhd = pathTo(moov, trak, 'mdia', 'mdhd');
    const hdlr = pathTo(moov, trak, 'mdia', 'hdlr');
    const stbl = pathTo(moov, trak, 'mdia', 'minf', 'stbl');
    const stsd = stbl && child(moov, stbl, 'stsd');
    if (!tkhd || !mdhd || !hdlr || !stsd) continue;
    const kind = moov.toString('latin1', hdlr.body + 8, hdlr.body + 12);
    if (kind !== 'vide' && kind !== 'soun') continue;
    const timescale = moov.readUInt32BE(mdhd.body + (moov[mdhd.body] === 1 ? 20 : 12));
    tracks.push({
      id: moov.readUInt32BE(tkhd.body + (moov[tkhd.body] === 1 ? 20 : 12)),
      kind, timescale, shift: editShift(moov, trak, movieTimescale, timescale),
      entry: sampleEntry(moov, stsd), stsd: Buffer.from(moov.subarray(stsd.at, stsd.at + stsd.size)),
      samples: tableSamples(moov, stbl), defaults: { duration: 0, size: 0, flags: 0 }, nextDts: 0,
    });
  }
  const mvex = child(moov, root, 'mvex');
  for (const trex of mvex ? childrenOf(moov, mvex, 'trex') : []) {
    const track = tracks.find((t) => t.id === moov.readUInt32BE(trex.body + 4));
    if (track) track.defaults = { duration: moov.readUInt32BE(trex.body + 12), size: moov.readUInt32BE(trex.body + 16), flags: moov.readUInt32BE(trex.body + 20) };
  }
  for (const box of top.filter((b) => b.type === 'moof')) {
    const moof = await reader.read(box.at, box.size);
    if (moof) addFragment(moof, box.at, tracks);
  }
  // Samples past the end of the file belong to a fragment whose data was never written.
  for (const track of tracks) {
    track.samples = track.samples.filter((s) => s.size > 0 && s.offset + s.size <= reader.size);
    if (track.shift) for (const s of track.samples) { s.dts -= track.shift; s.cts -= track.shift; }
  }
  return { video: tracks.find((t) => t.kind === 'vide') ?? null, audio: tracks.find((t) => t.kind === 'soun') ?? null };
}

/** The data of `samples` in one buffer (neighbouring samples read together): { data, offsets }. */
export async function readSamples(reader, samples) {
  const total = samples.reduce((sum, s) => sum + s.size, 0);
  const data = Buffer.alloc(total);
  const offsets = [];
  let at = 0;
  for (let i = 0; i < samples.length;) {
    let j = i;
    let length = samples[i].size;
    while (j + 1 < samples.length && samples[j + 1].offset === samples[j].offset + samples[j].size) { j += 1; length += samples[j].size; }
    if (!(await reader.read(samples[i].offset, length, data, at))) throw new Error('The video file ended early.');
    for (let k = i; k <= j; k += 1) { offsets.push(at); at += samples[k].size; }
    i = j + 1;
  }
  return { data, offsets };
}

const hex = (byte) => byte.toString(16).padStart(2, '0');

/** The WebCodecs codec string for an H.264 or HEVC sample description, or null for anything else. */
export function decoderCodec(entry) {
  const c = entry?.config;
  if (!c || c.length < 4) return null;
  if (entry.type === 'avc1' || entry.type === 'avc3') return `${entry.type}.${hex(c[1])}${hex(c[2])}${hex(c[3])}`;
  if ((entry.type === 'hvc1' || entry.type === 'hev1') && c.length >= 13) {
    const space = c[1] >> 6;
    const compatibility = c.readUInt32BE(2);
    let reversed = 0;
    for (let bit = 0; bit < 32; bit += 1) if ((compatibility >>> bit) & 1) reversed |= 1 << (31 - bit);
    const constraints = [...c.subarray(6, 12)];
    while (constraints.length && constraints.at(-1) === 0) constraints.pop();
    return [entry.type, `${space ? 'ABC'[space - 1] : ''}${c[1] & 0x1f}`, (reversed >>> 0).toString(16).toUpperCase(),
      `${(c[1] >> 5) & 1 ? 'H' : 'L'}${c[12]}`, ...constraints.map((b) => b.toString(16).toUpperCase())].join('.');
  }
  return null;
}

// ---------- Writing ----------

export const VIDEO_TIMESCALE = 90_000;
export const VIDEO_TRACK = 1;
export const AUDIO_TRACK = 2;

const u8 = (n) => Buffer.from([n]);
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u24 = (n) => Buffer.from([(n >> 16) & 255, (n >> 8) & 255, n & 255]);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const text = (s) => Buffer.from(s, 'latin1');
const zeros = (n) => Buffer.alloc(n);

export function box(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(8 + body.length), text(type), body]);
}
export const fullBox = (type, version, flags, ...parts) => box(type, u8(version), u24(flags), ...parts);
const MATRIX = Buffer.concat([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].map(u32));
const EMPTY_TABLES = () => [fullBox('stts', 0, 0, u32(0)), fullBox('stsc', 0, 0, u32(0)), fullBox('stsz', 0, 0, u32(0), u32(0)), fullBox('stco', 0, 0, u32(0))];
const DINF = () => box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));

function trak(id, { width = 0, height = 0, volume = 0, timescale, handler, name, header, stsd }) {
  return box('trak',
    fullBox('tkhd', 0, 3, u32(0), u32(0), u32(id), u32(0), u32(0), zeros(8), u16(0), u16(0), u16(volume), u16(0), MATRIX, u32(width * 65536), u32(height * 65536)),
    box('mdia',
      fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(0), u16(0x55c4), u16(0)),
      fullBox('hdlr', 0, 0, u32(0), text(handler), zeros(12), text(`${name}\0`)),
      box('minf', header, DINF(), box('stbl', stsd, ...EMPTY_TABLES()))));
}

/**
 * The start of a fragmented MP4 (ftyp + moov): H.264 video (`avcC`, the encoder's decoder settings) and, when
 * given, the sound track with its original sample description (`stsd`, copied as it is).
 */
export function initSegment({ width, height, avcC, audio = null }) {
  const avc1 = box('avc1', zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(0x00480000), u32(0x00480000), u32(0), u16(1), zeros(32),
    u16(0x0018), Buffer.from([0xff, 0xff]), box('avcC', Buffer.from(avcC)));
  const tracks = [trak(VIDEO_TRACK, { width, height, timescale: VIDEO_TIMESCALE, handler: 'vide', name: 'VideoHandler',
    header: fullBox('vmhd', 0, 1, zeros(8)), stsd: fullBox('stsd', 0, 0, u32(1), avc1) })];
  const trex = [fullBox('trex', 0, 0, u32(VIDEO_TRACK), u32(1), u32(0), u32(0), u32(0))];
  if (audio) {
    tracks.push(trak(AUDIO_TRACK, { volume: 0x0100, timescale: audio.timescale, handler: 'soun', name: 'SoundHandler',
      header: fullBox('smhd', 0, 0, u16(0), u16(0)), stsd: audio.stsd }));
    trex.push(fullBox('trex', 0, 0, u32(AUDIO_TRACK), u32(1), u32(0), u32(0), u32(0)));
  }
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0), u32(0x00010000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(tracks.length + 1));
  return Buffer.concat([box('ftyp', text('iso5'), u32(512), text('iso5'), text('iso6'), text('mp41')), box('moov', mvhd, ...tracks, box('mvex', ...trex))]);
}

const KEY_FLAGS = 0x02000000;
const DELTA_FLAGS = 0x01010000;

/**
 * One fragment (moof + mdat) as a list of buffers. `tracks`: [{ id, video, baseTime, samples: [{ duration, size,
 * key, ctsOffset }], data: Buffer[] }]; each track's data in sample order.
 */
export function fragment(sequence, tracks) {
  const used = tracks.filter((t) => t.samples.length);
  const traf = (t, dataOffset) => {
    const flags = 0x1 | 0x100 | 0x200 | (t.video ? 0x400 | 0x800 : 0);
    const entries = t.samples.flatMap((s) => (t.video ? [u32(s.duration), u32(s.size), u32(s.key ? KEY_FLAGS : DELTA_FLAGS), i32(s.ctsOffset ?? 0)] : [u32(s.duration), u32(s.size)]));
    return box('traf', fullBox('tfhd', 0, 0x20000, u32(t.id)), fullBox('tfdt', 1, 0, u64(t.baseTime)),
      fullBox('trun', t.video ? 1 : 0, flags, u32(t.samples.length), i32(dataOffset), ...entries));
  };
  const moofWith = (offsets) => box('moof', fullBox('mfhd', 0, 0, u32(sequence)), ...used.map((t, i) => traf(t, offsets[i])));
  const sizes = used.map((t) => t.samples.reduce((sum, s) => sum + s.size, 0));
  const offsets = [];
  let at = moofWith(used.map(() => 0)).length + 8;
  for (const size of sizes) { offsets.push(at); at += size; }
  const mdatSize = 8 + sizes.reduce((sum, size) => sum + size, 0);
  return [moofWith(offsets), Buffer.concat([u32(mdatSize), text('mdat')]), ...used.flatMap((t) => t.data)];
}
