// Encodes a video's picture again, smaller, with Chromium's WebCodecs (the graphics card's video engine when it
// has one). The main process sends the samples about 2 s at a time and writes the file (shrink.js); this decodes
// them, scales them down to the planned size, drops frames above 30 fps and encodes them as H.264 at the planned
// bitrate with a keyframe every 2 s, like ClimbCoach's recordings. Timestamps stay as they were.

// High, Main and Baseline profile at level 4.0, which covers 1080p at 30 fps.
const ENCODERS = ['avc1.640028', 'avc1.4d0028', 'avc1.42e028'];
const IN_FLIGHT = 8;

async function encoderConfig(target) {
  for (const codec of ENCODERS) {
    // Constant bitrate keeps the file at the planned size; variable when the encoder has no constant mode.
    for (const bitrateMode of ['constant', 'variable']) {
      const config = { codec, width: target.width, height: target.height, bitrate: target.bitrate, framerate: target.fps, bitrateMode, latencyMode: 'quality', avc: { format: 'avc' } };
      try {
        if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
      } catch { /* the next one */ }
    }
  }
  return null;
}

/**
 * `job`: { id, codec, description, width, height, target: { width, height, bitrate, fps, keyframeSeconds } }.
 * `io`: { read(id) → { data, samples, done } | { stop }, write(id, { data, chunks, description }) → keep going }.
 * Returns false when the main process stopped the job (cancelled).
 */
export async function transcode(job, io) {
  const decoderConfig = { codec: job.codec, codedWidth: job.width, codedHeight: job.height };
  if (job.description) decoderConfig.description = new Uint8Array(job.description);
  const decodable = await VideoDecoder.isConfigSupported(decoderConfig).catch(() => ({ supported: false }));
  if (!decodable.supported) throw new Error(`This PC can't decode the video's picture (${job.codec}).`);
  const target = job.target;
  const config = await encoderConfig(target);
  if (!config) throw new Error('This PC can\'t encode H.264 video in ClimbCoach.');

  const scaled = target.width !== job.width || target.height !== job.height;
  const canvas = scaled ? new OffscreenCanvas(target.width, target.height) : null;
  const context = canvas?.getContext('2d', { alpha: false });
  const slot = 1e6 / target.fps;
  const keyEvery = target.keyframeSeconds * 1e6;
  let failure = null;
  let nextDue = -Infinity;
  let lastKey = -Infinity;
  let description = null;
  let descriptionSent = false;
  let encoded = [];

  const encoder = new VideoEncoder({
    output: (chunk, metadata) => {
      const settings = metadata?.decoderConfig?.description;
      if (!description && settings) description = ArrayBuffer.isView(settings) ? new Uint8Array(settings.buffer.slice(settings.byteOffset, settings.byteOffset + settings.byteLength)) : new Uint8Array(settings.slice(0));
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      encoded.push({ data, timestamp: chunk.timestamp, key: chunk.type === 'key' });
    },
    error: (error) => { failure ??= error; },
  });
  encoder.configure(config);

  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        // At most 30 fps: a frame is kept when it's due (a quarter slot early is fine), and the next one is due a
        // slot later, so 60 fps keeps every other frame and uneven rates still give 30.
        // Frames before 0 are only there to decode the ones after (the file's edit list starts later).
        if (failure || frame.timestamp < 0 || frame.timestamp < nextDue - slot * 0.25) return;
        nextDue = Number.isFinite(nextDue) ? Math.max(nextDue + slot, frame.timestamp + slot * 0.5) : frame.timestamp + slot;
        const keyFrame = frame.timestamp >= lastKey + keyEvery;
        if (keyFrame) lastKey = frame.timestamp;
        if (scaled) {
          context.drawImage(frame, 0, 0, target.width, target.height);
          const copy = new VideoFrame(canvas, { timestamp: frame.timestamp, duration: Math.round(slot) });
          encoder.encode(copy, { keyFrame });
          copy.close();
        } else {
          encoder.encode(frame, { keyFrame });
        }
      } catch (error) {
        failure ??= error;
      } finally {
        frame.close();
      }
    },
    error: (error) => { failure ??= error; },
  });
  decoder.configure(decoderConfig);

  /** Sends what was encoded so far in one buffer; answers whether to keep going. */
  async function send() {
    if (!encoded.length) return true;
    const chunks = encoded;
    encoded = [];
    const data = new Uint8Array(chunks.reduce((sum, c) => sum + c.data.byteLength, 0));
    let at = 0;
    const list = chunks.map((c) => {
      data.set(c.data, at);
      const item = { offset: at, size: c.data.byteLength, timestamp: c.timestamp, key: c.key };
      at += c.data.byteLength;
      return item;
    });
    const go = await io.write(job.id, { data, chunks: list, description: descriptionSent ? null : description });
    if (description) descriptionSent = true;
    return go !== false;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 4));
  try {
    for (;;) {
      if (failure) throw failure;
      const batch = await io.read(job.id);
      if (!batch || batch.stop) return false;
      const data = new Uint8Array(batch.data);
      for (const s of batch.samples) {
        decoder.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: s.timestamp, duration: s.duration, data: data.subarray(s.offset, s.offset + s.size) }));
      }
      // A few frames in flight, no more: decoded frames hold video memory.
      while (!failure && (decoder.decodeQueueSize > IN_FLIGHT || encoder.encodeQueueSize > IN_FLIGHT)) await settle();
      if (failure) throw failure;
      if (!(await send())) return false;
      if (batch.done) break;
    }
    await decoder.flush();
    await encoder.flush();
    if (failure) throw failure;
    return await send();
  } finally {
    if (decoder.state !== 'closed') decoder.close();
    if (encoder.state !== 'closed') encoder.close();
  }
}
