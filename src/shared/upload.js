// What Gemini's Files API takes (checked against Google's list of video formats, 2026-11-28): MP4, MOV, WebM, AVI,
// MPEG, FLV, WMV and 3GP, up to 2 GB per file. Matroska (.mkv, OBS's default) isn't on the list, so ClimbCoach says
// so before uploading instead of letting Google fail to process it. Bigger MP4 and MOV videos are made smaller on
// this PC first (shrink.js).

export const UPLOAD_LIMIT_BYTES = 2 * 1024 ** 3;

const GB = (bytes) => (bytes / 1024 ** 3).toFixed(1);
const extension = (path) => String(path).toLowerCase().split('.').pop();

/** Videos ClimbCoach can make smaller by itself when they're over the limit. */
export const canShrink = (path) => ['mp4', 'mov', 'm4v'].includes(extension(path));

/** Why this video can't go to Gemini as it is, with how to fix it; null when it can (maybe after shrinking). */
export function uploadProblem({ path = '', sizeBytes = 0 } = {}) {
  const ext = extension(path);
  if (ext === 'mkv') {
    return 'Gemini can\'t read .mkv videos. In OBS, File → Remux Recordings turns this file into an .mp4 in a few seconds '
      + 'without re-encoding; import that one. So it doesn\'t happen again: OBS Settings → Output → Recording Format → MP4 or Fragmented MP4.';
  }
  if (sizeBytes > UPLOAD_LIMIT_BYTES && !canShrink(path)) {
    return `Gemini takes videos up to 2 GB; this one is ${GB(sizeBytes)} GB. ClimbCoach can make .mp4 and .mov videos smaller by itself, `
      + `but not .${ext}. In OBS, record as MP4 at about 8,000 Kbps at 1080p (a 15-minute match is then near 1 GB).`;
  }
  return null;
}

/** What happens to a video over the limit that ClimbCoach can make smaller; null otherwise. */
export function uploadNote({ path = '', sizeBytes = 0 } = {}) {
  if (sizeBytes <= UPLOAD_LIMIT_BYTES || !canShrink(path)) return null;
  return `This video is ${GB(sizeBytes)} GB, over Gemini's 2 GB limit. Before the upload ClimbCoach makes a smaller copy on this PC `
    + '(at most 1080p and 30 fps; it takes a while). Your file stays as it is.';
}
