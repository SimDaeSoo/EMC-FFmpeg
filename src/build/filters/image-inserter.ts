/**
 * ImageInserter (input & output / preprocessor level) -> movie= + overlay
 * chains. Each InsertableImage becomes one overlay FilterStep wired through
 * filter_complex by the assembler (see types.FilterStep / wireChain).
 */
import type { ImageInserter, InsertableImage } from '@aws-sdk/client-mediaconvert';
import { JobContext, timecodeToSeconds } from '@build/context';
import { overlayColorFilters } from '@build/filters/overlay-colorspace';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { FilterStep } from '@types';

function escapeFilterValue(rawValue: string): string {
  // Emitted inside a single-quoted movie='...' token, parsed by libavfilter in
  // TWO passes (filtergraph split, then the filter option parser). `\`/`:` are
  // escaped to survive the inner pass; the outer quotes protect `, ; [ ]`. An
  // apostrophe is special at BOTH passes, so the plain '\'' close-reopen is
  // stripped by the inner parser and truncates the path; '\\\'' instead yields a
  // literal `\'` after the outer pass that the inner parser unescapes to `'`.
  return rawValue.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "'\\\\\\''");
}

export function applyImageInserter(
  filters: FilterStep[],
  inserter: ImageInserter,
  jobContext: JobContext,
  path: string,
  baseMatrix: string | null = null,
): void {
  const images = inserter.InsertableImages ?? [];
  if (images.length === 0) return;

  if (inserter.SdrReferenceWhiteLevel !== undefined) {
    jobContext.warn(
      `${path}.SdrReferenceWhiteLevel`,
      'SDR reference white-level scaling for overlay images in HDR10 outputs cannot be expressed as a single overlay filter; the image is overlaid without luminance remapping.',
      'partial',
    );
  }

  // Higher Layer should render on top => overlay later. Stable-sort ascending.
  const sorted = images
    .map((image, i) => ({ image, i }))
    .sort((first, second) => (first.image.Layer ?? 0) - (second.image.Layer ?? 0) || first.i - second.i);

  sorted.forEach(({ image, i }) => {
    const step = imageStep(image, jobContext, `${path}.InsertableImages[${i}]`, baseMatrix);
    if (step) filters.push(step);
  });
}

function imageStep(image: InsertableImage, jobContext: JobContext, path: string, baseMatrix: string | null): FilterStep | null {
  if (!image.ImageInserterInput) {
    jobContext.warn(path, 'Inserted image has no ImageInserterInput; skipped.', 'note');
    return null;
  }
  const fps = jobContext.timelineFps;
  const preFilters: string[] = [];

  // resize when explicit dimensions are given (-1 keeps aspect on the omitted axis)
  if (image.Width !== undefined || image.Height !== undefined) {
    preFilters.push(`scale=${image.Width ?? -1}:${image.Height ?? -1}`);
  }
  // ensure an alpha plane for opacity / fade alpha
  preFilters.push('format=rgba');

  // LOW: the MediaConvert default Opacity IS 50 ("0 transparent, 100 opaque,
  // Default is 50" per the API model), so the ?? 50 fallback matches the
  // documented default; no change needed.
  const opacity = image.Opacity ?? 50;
  if (opacity < 100) {
    preFilters.push(`colorchannelmixer=aa=${(opacity / 100).toFixed(3)}`);
  }

  // timing
  const start = image.StartTime ? timecodeToSeconds(image.StartTime, fps) : null;
  const startSec = start ?? 0;
  const durSec = image.Duration !== undefined ? image.Duration / 1000 : undefined;
  const endSec = durSec !== undefined ? startSec + durSec : undefined;

  // fades on the overlay's alpha channel
  if (image.FadeIn !== undefined && image.FadeIn > 0) {
    preFilters.push(`fade=t=in:st=${startSec.toFixed(3)}:d=${(image.FadeIn / 1000).toFixed(3)}:alpha=1`);
  }
  if (image.FadeOut !== undefined && image.FadeOut > 0 && endSec !== undefined) {
    const fadeOutDuration = image.FadeOut / 1000;
    const fadeOutStart = Math.max(startSec, endSec - fadeOutDuration);
    preFilters.push(`fade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOutDuration.toFixed(3)}:alpha=1`);
  }

  // Convert RGBA -> YUV in the BASE video's matrix and limited (tv) range, then
  // tag the result to MATCH the base so the overlay composites without regrading
  // the base. Two distinct failure modes are being avoided:
  //  1. logo colours: swscale's RGB->YUV default is BT.601 (verified: pure red
  //     Y=81 vs bt709 63) and full-range; both shift the logo against the video.
  //     out_color_matrix=<base>:out_range=tv pins the right coefficients.
  //  2. WHOLE-FRAME base shift: out_color_matrix also TAGS the logo frame with
  //     that matrix. If the tag differs from the base's, the overlay filter
  //     regrades the ENTIRE base frame to reconcile them (verified: untagged base
  //     + bt709 logo -> flat bg Y 166.5->153.4 across every pixel, even where the
  //     logo alpha is 0). MediaConvert instead composites the logo into the
  //     video's space and leaves the video untouched. overlayColorFilters() tags
  //     the logo with the resolved base matrix (or `unknown` for untagged
  //     sources) so the tags match and the base is preserved. See
  //     overlay-colorspace.ts for how the base matrix is resolved.
  preFilters.push(...overlayColorFilters(baseMatrix));

  const overlayX = image.ImageX ?? 0;
  const overlayY = image.ImageY ?? 0;
  let overlayArgs = `${overlayX}:${overlayY}`;
  if (image.StartTime || durSec !== undefined) {
    const enableStart = startSec.toFixed(3);
    const enableEnd = endSec !== undefined ? endSec.toFixed(3) : '1e9';
    overlayArgs += `:enable='between(t,${enableStart},${enableEnd})'`;
  }

  return { overlaySrc: `movie='${escapeFilterValue(image.ImageInserterInput)}'`, overlayArgs: overlayArgs, overlayPre: preFilters };
}

export const coverage: CoverageDecl = {
  'ImageInserter.InsertableImages': handled('one overlay per image'),
  'ImageInserter.SdrReferenceWhiteLevel': unsupported(
    'per-overlay SDR white-level scaling for HDR10 outputs is not expressible as an overlay filter',
  ),

  'InsertableImage.ImageInserterInput': handled("movie='...' source"),
  'InsertableImage.Layer': handled('overlay ordering (ascending Layer applied first)'),
  'InsertableImage.ImageX': handled('overlay x'),
  'InsertableImage.ImageY': handled('overlay y'),
  'InsertableImage.Width': handled('scale on the overlay source'),
  'InsertableImage.Height': handled('scale on the overlay source'),
  'InsertableImage.Opacity': handled('colorchannelmixer=aa'),
  'InsertableImage.FadeIn': handled('fade=t=in:alpha=1'),
  'InsertableImage.FadeOut': handled('fade=t=out:alpha=1'),
  'InsertableImage.Duration': handled("overlay enable='between(t,...)' end"),
  'InsertableImage.StartTime': handled("overlay enable='between(t,...)' start"),
};
