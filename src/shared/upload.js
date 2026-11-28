// What Gemini's Files API takes (checked against Google's list of video formats, 2026-11-28): MP4, MOV, WebM, AVI,
// MPEG, FLV, WMV and 3GP, up to 2 GB per file. Matroska (.mkv, OBS's default) isn't on the list, so ClimbCoach says
// so before uploading instead of letting Google fail to process it.

export const UPLOAD_LIMIT_BYTES = 2 * 1024 ** 3;

const GB = (bytes) => (bytes / 1024 ** 3).toFixed(1);

/** Why this video can't go to Gemini as it is, with how to fix it; null when it can. */
export function uploadProblem({ path = '', sizeBytes = 0 } = {}) {
  const ext = String(path).toLowerCase().split('.').pop();
  if (ext === 'mkv') {
    return 'Gemini can\'t read .mkv videos. In OBS, File → Remux Recordings turns this file into an .mp4 in a few seconds '
      + 'without re-encoding; import that one. So it doesn\'t happen again: OBS Settings → Output → Recording Format → MP4 or Fragmented MP4.';
  }
  if (sizeBytes > UPLOAD_LIMIT_BYTES) {
    return `Gemini takes videos up to 2 GB; this one is ${GB(sizeBytes)} GB. Record at a lower bitrate (in OBS about 8,000 Kbps at 1080p `
      + 'keeps a 15-minute match near 1 GB), or record the match with ClimbCoach.';
  }
  return null;
}
