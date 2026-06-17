/**
 * Resolve the YUV matrix the BASE video frame carries at an overlay's composite
 * point, so a logo/graphic overlay can be tagged to MATCH it.
 *
 * Why this matters: the `overlay` filter converts the base frame to reconcile a
 * colorspace-tag mismatch between the two inputs. A logo converted with an
 * explicit `scale=out_color_matrix=bt709` is tagged bt709; composited over an
 * untagged (or differently-tagged) base, ffmpeg regrades the WHOLE base frame
 * (verified: flat background Y 166.5 -> 153.4, ~12-unit luma shift across every
 * pixel, even where the logo alpha is 0). MediaConvert does the opposite: it
 * composites the logo INTO the video's colorspace and leaves the video pixels
 * untouched. Tagging the logo with the base matrix reproduces that — the tags
 * match, so `overlay` does no base conversion.
 *
 * Returns null when the base matrix is unknown (untagged source, no conversion):
 * the caller then strips the logo's matrix tag to `unknown` so both sides match
 * as unspecified (the common pinkfong case — production H.264 masters are
 * untagged).
 */
import type { JobContext } from '@build/context';

/** ffmpeg/probe "unspecified"/"unknown"/"" all mean "no tag" -> null. */
function normalizeMatrix(value: string | null | undefined): string | null {
  return value && value !== 'unknown' && value !== 'unspecified' ? value : null;
}

/** Infer the YUV matrix from primaries/transfer (mirrors video.ts + inputs.ts). */
function inferMatrix(primaries: string | null, trc: string | null): string {
  const p = primaries ?? '';
  const t = trc ?? '';
  if (['smpte170m', 'bt470bg', 'bt470m', 'smpte240m'].includes(p)) return 'smpte170m';
  if (p.startsWith('bt2020') || ['smpte2084', 'arib-std-b67', 'smpte428'].includes(t)) return 'bt2020nc';
  return 'bt709';
}

/** VideoSelector.ColorSpace override -> matrix (mirrors inputs.ts colorSpaceFilterMap). */
const SELECTOR_MATRIX: Record<string, string> = {
  REC_601: 'smpte170m',
  REC_709: 'bt709',
  HDR10: 'bt2020nc',
  HLG_2020: 'bt2020nc',
  P3DCI: 'bt709',
  P3D65_SDR: 'bt709',
  P3D65_HDR: 'bt2020nc',
};

/** ColorCorrector.ColorSpaceConversion target -> matrix (mirrors video-preprocessors.ts). */
const CONVERSION_MATRIX: Record<string, string> = {
  FORCE_709: 'bt709',
  FORCE_601: 'smpte170m',
  FORCE_HDR10: 'bt2020nc',
  FORCE_HLG_2020: 'bt2020nc',
  FORCE_P3DCI: 'bt709',
  FORCE_P3D65_SDR: 'bt709',
  FORCE_P3D65_HDR: 'bt2020nc',
};

export interface OverlayBaseMatrixOptions {
  /** input the overlay composites onto (default 0 — colour follows input 0). */
  inputIndex?: number;
  /** that input's VideoSelector (ColorSpace override). */
  videoSelector?: { ColorSpace?: string; ColorSpaceUsage?: string };
  /**
   * Output-level ColorCorrector.ColorSpaceConversion, when the overlay runs
   * AFTER it (output ImageInserter). zscale retags the base to this target.
   */
  colorSpaceConversion?: string;
}

export function overlayBaseMatrix(jobContext: JobContext, opts: OverlayBaseMatrixOptions): string | null {
  // 1. Output ColorSpaceConversion (zscale) runs before the overlay and retags
  //    the base to its target matrix.
  const conversion = opts.colorSpaceConversion;
  if (conversion && conversion !== 'NONE') return CONVERSION_MATRIX[conversion] ?? null;

  // 2. Explicit input ColorSpace override (mirrors inputs.ts).
  const videoSelector = opts.videoSelector;
  if (videoSelector?.ColorSpaceUsage !== 'FALLBACK' && videoSelector?.ColorSpace && videoSelector.ColorSpace !== 'FOLLOW') {
    return SELECTOR_MATRIX[videoSelector.ColorSpace] ?? null;
  }

  // 3. FOLLOW: the decoded frame carries the source matrix tag when present.
  const video = jobContext.probe(opts.inputIndex ?? 0)?.video;
  const explicit = normalizeMatrix(video?.colorSpace);
  if (explicit) return explicit;

  // 4. Primaries-only sources: inputs.ts injects setparams=colorspace=<inferred>
  //    ONLY when the inferred matrix is non-bt709 (bt709 is swscale's default and
  //    is left untagged on the frame). Mirror that exactly: a bt709 inference
  //    leaves the frame matrix UNKNOWN (-> null), a non-bt709 inference is tagged.
  const primaries = normalizeMatrix(video?.colorPrimaries);
  if (primaries) {
    const inferred = inferMatrix(primaries, normalizeMatrix(video?.colorTrc));
    return inferred !== 'bt709' ? inferred : null;
  }

  // 5. Untagged source -> unknown matrix.
  return null;
}

/**
 * Build the RGB->YUV conversion + tag filters for an overlay graphic so it
 * composites in the base's matrix and does NOT regrade the base.
 *  - out_color_matrix uses the resolved matrix (bt709 default for untagged HD,
 *    which is swscale's default and what MediaConvert assumes).
 *  - the matrix TAG is set to the base matrix (or `unknown` when untagged) so
 *    the overlay sees matching tags. primaries/trc are stripped to `unknown`:
 *    only the matrix drives the overlay's YUV conversion (verified), and
 *    stripping keeps the logo's primaries/trc from leaking into the output VUI.
 */
export function overlayColorFilters(baseMatrix: string | null): string[] {
  const conversionMatrix = baseMatrix ?? 'bt709';
  const tagMatrix = baseMatrix ?? 'unknown';
  return [
    `scale=out_color_matrix=${conversionMatrix}:out_range=tv`,
    'format=yuva420p',
    `setparams=colorspace=${tagMatrix}:color_primaries=unknown:color_trc=unknown`,
  ];
}

/**
 * The YUV matrix the OUTPUT will be tagged with (mirrors video.ts's source-color
 * resolution): MediaConvert takes colour from input 0, falling back through the
 * inputs to the first that carries colour, and infers the matrix from primaries
 * when the matrix tag is absent. Returns null when NO input carries colour — the
 * output is then left untagged (no `-colorspace` flag, so no encoder matrix
 * conversion to guard against).
 *
 * Used to normalise concat segments to a single matrix before stitching: when
 * inputs disagree (e.g. a bt709 intro + an untagged main feature), the concat
 * filter drops the matrix tag to `unknown`, and the encoder's `-colorspace`
 * flag then triggers a bt601→target conversion that shifts luma. Tagging every
 * segment to this matrix keeps concat's tag and matches MediaConvert.
 */
export function resolveOutputMatrix(jobContext: JobContext): string | null {
  const inputCount = jobContext.settings.Inputs?.length ?? 1;
  const followIndex = (jobContext.settings.FollowSource ?? 1) - 1;
  let video = jobContext.probe(0)?.video ?? null;
  // first input has no colour data -> walk the remaining inputs (mirrors video.ts)
  if (!normalizeMatrix(video?.colorPrimaries) && !normalizeMatrix(video?.colorTrc)) {
    for (let i = 1; i < inputCount; i++) {
      const candidateVideo = jobContext.probe(i)?.video;
      if (normalizeMatrix(candidateVideo?.colorPrimaries) || normalizeMatrix(candidateVideo?.colorTrc)) {
        video = candidateVideo ?? null;
        break;
      }
    }
  }
  video ??= jobContext.probe(followIndex)?.video ?? null;
  const primaries = normalizeMatrix(video?.colorPrimaries);
  const trc = normalizeMatrix(video?.colorTrc);
  const matrix = normalizeMatrix(video?.colorSpace);
  const hasSourceColor = !!(primaries || trc || matrix);
  if (!hasSourceColor) return null;
  return matrix ?? inferMatrix(primaries, trc);
}
