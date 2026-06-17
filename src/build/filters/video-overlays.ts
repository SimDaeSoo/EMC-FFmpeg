/**
 * Input.VideoOverlays -> overlay filter chains (owned by the captions/preproc
 * module). Each overlay pulls its source in with movie= and is composited via
 * the overlay filter; crop/scale run on the overlay source (overlayPre), while
 * x/y/enable (and any animated transition) are encoded in the overlay args.
 */
import type { VideoOverlay, VideoOverlayCrop, VideoOverlayPosition } from '@aws-sdk/client-mediaconvert';
import { JobContext, timecodeToSeconds } from '@build/context';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { FilterStep, KeyValueArg } from '@types';

export function applyVideoOverlays(filters: FilterStep[], overlays: VideoOverlay[], jobContext: JobContext, path: string): void {
  overlays.forEach((overlay, i) => {
    const step = overlayStep(overlay, jobContext, `${path}[${i}]`);
    if (step) filters.push(step);
  });
}

function overlayStep(overlay: VideoOverlay, jobContext: JobContext, path: string): FilterStep | null {
  const input = overlay.Input;
  if (!input?.FileInput) {
    jobContext.warn(path, 'Video overlay has no Input.FileInput; skipped.', 'note');
    return null;
  }
  const fps = jobContext.timelineFps;
  const preFilters: string[] = [];
  const isRepeat = overlay.Playback === 'REPEAT' || overlay.Playback === undefined;

  // ---- dedicated -i input (NOT the movie filter): the movie filter's loop
  // implementation (rewind + PTS reset) stalls on real-world qtrle/ARGB overlay
  // videos (same failure and fix as MotionImageInserter). Input clipping start
  // becomes an input-level -ss; the end is trimmed on the overlay branch.
  const inputArgs: KeyValueArg[] = [];
  if (isRepeat) inputArgs.push(['stream_loop', '-1']);

  const clip = input.InputClippings?.[0];
  let clipStart = 0;
  if (clip) {
    if ((input.InputClippings?.length ?? 0) > 1) {
      jobContext.warn(
        `${path}.Input.InputClippings`,
        'Multiple overlay input clippings are not supported by a single overlay input; only the first clip is used.',
        'partial',
      );
    }
    if (clip.StartTimecode) {
      const clipStartSeconds = timecodeToSeconds(clip.StartTimecode, fps);
      if (clipStartSeconds !== null) {
        clipStart = clipStartSeconds;
        inputArgs.push(['ss', clipStartSeconds.toFixed(3)]);
      }
    }
  }
  if (clip?.EndTimecode) {
    const clipEndSeconds = timecodeToSeconds(clip.EndTimecode, fps);
    if (clipEndSeconds !== null) preFilters.push(`trim=end=${(clipEndSeconds - clipStart).toFixed(3)}`, 'setpts=PTS-STARTPTS');
  }
  if (input.TimecodeSource && input.TimecodeSource !== 'EMBEDDED') {
    jobContext.warn(
      `${path}.Input.TimecodeSource`,
      'Overlay clip timecodes are interpreted as zero-based offsets into the overlay file; an alternate overlay timecode source is approximated.',
      'note',
    );
  }
  if (input.AudioSelectors && Object.keys(input.AudioSelectors).length > 0) {
    jobContext.warn(
      `${path}.Input.AudioSelectors`,
      'Audio from the video overlay is not mixed into the output; only the video is composited.',
      'partial',
    );
  }

  if (isRepeat) {
    jobContext.warn(
      `${path}.Playback`,
      'REPEAT loops the overlay (-stream_loop -1) for the duration of the base video (overlay shortest=1).',
      'note',
    );
  }

  // ---- crop on the overlay source
  if (overlay.Crop) preFilters.push(cropExpression(overlay.Crop));

  // ---- scale (InitialPosition Width/Height) on the overlay source
  const initialPosition = overlay.InitialPosition;
  if (initialPosition && (initialPosition.Width !== undefined || initialPosition.Height !== undefined)) {
    preFilters.push(scaleExpression(initialPosition));
  }
  if (initialPosition?.Opacity !== undefined && initialPosition.Opacity < 100) {
    preFilters.push('format=rgba', `colorchannelmixer=aa=${(initialPosition.Opacity / 100).toFixed(3)}`);
  }

  // ---- position (with optional animated transition) + time window
  const startX = positionExpression(initialPosition?.XPosition, initialPosition?.Unit, 'x');
  const startY = positionExpression(initialPosition?.YPosition, initialPosition?.Unit, 'y');

  let xPositionExpr = startX;
  let yPositionExpr = startY;
  const transitions = overlay.Transitions ?? [];
  if (transitions.length > 0) {
    if (transitions.length > 1) {
      jobContext.warn(
        `${path}.Transitions`,
        'Multiple overlay transitions are not supported; only the first transition is animated.',
        'partial',
      );
    }
    const transition = transitions[0];
    const transitionStart = transition.StartTimecode ? timecodeToSeconds(transition.StartTimecode, fps) : null;
    const transitionEnd = transition.EndTimecode ? timecodeToSeconds(transition.EndTimecode, fps) : null;
    const endPosition = transition.EndPosition;
    if (transitionStart !== null && transitionEnd !== null && transitionEnd > transitionStart && endPosition) {
      const endX = positionExpression(endPosition.XPosition, endPosition.Unit, 'x');
      const endY = positionExpression(endPosition.YPosition, endPosition.Unit, 'y');
      xPositionExpr = linearInterpolate(startX, endX, transitionStart, transitionEnd);
      yPositionExpr = linearInterpolate(startY, endY, transitionStart, transitionEnd);
    } else {
      jobContext.warn(
        `${path}.Transitions`,
        'Overlay transition is missing start/end timecodes or an end position; static position used.',
        'partial',
      );
    }
  }

  // overlay enable window from the base-video Start/End timecodes
  const startSec = overlay.StartTimecode ? timecodeToSeconds(overlay.StartTimecode, fps) : null;
  const endSec = overlay.EndTimecode ? timecodeToSeconds(overlay.EndTimecode, fps) : null;
  let overlayArgs = `${xPositionExpr}:${yPositionExpr}`;
  // REPEAT loops the overlay forever, so the overlay MUST end with the (finite)
  // base (shortest=1) or framesync would repeat the base's last frame against
  // the infinite overlay. ONCE: stop compositing at the overlay's EOF
  // (eof_action=pass) instead of freezing its last frame.
  overlayArgs += isRepeat ? ':shortest=1' : ':eof_action=pass';
  if (startSec !== null || endSec !== null) {
    const enableStart = (startSec ?? 0).toFixed(3);
    const enableEnd = endSec !== null ? endSec.toFixed(3) : '1e9';
    overlayArgs += `:enable='between(t,${enableStart},${enableEnd})'`;
  }

  return { overlaySrc: input.FileInput, overlayInputArgs: inputArgs, overlayArgs, overlayPre: preFilters };
}

/** crop=W:H:X:Y; PERCENTAGE is relative to the overlay's own frame (iw/ih). */
function cropExpression(crop: VideoOverlayCrop): string {
  const isPercentage = crop.Unit === 'PERCENTAGE';
  const width = crop.Width ? dimensionExpression(crop.Width, isPercentage, 'in_w') : 'in_w';
  const height = crop.Height ? dimensionExpression(crop.Height, isPercentage, 'in_h') : 'in_h';
  const xOffset = crop.X ? dimensionExpression(crop.X, isPercentage, 'in_w') : '0';
  const yOffset = crop.Y ? dimensionExpression(crop.Y, isPercentage, 'in_h') : '0';
  return `crop=${width}:${height}:${xOffset}:${yOffset}`;
}

/** scale on the overlay source; PERCENTAGE is relative to the overlay (iw/ih). */
function scaleExpression(position: VideoOverlayPosition): string {
  const isPercentage = position.Unit === 'PERCENTAGE';
  const width = position.Width !== undefined ? dimensionExpression(position.Width, isPercentage, 'iw') : '-1';
  const height = position.Height !== undefined ? dimensionExpression(position.Height, isPercentage, 'ih') : '-1';
  return `scale=${width}:${height}`;
}

/** overlay x/y position; PERCENTAGE is relative to the base frame (main_w/h). */
function positionExpression(value: number | undefined, unit: string | undefined, axis: 'x' | 'y'): string {
  if (value === undefined) return '0';
  if (unit === 'PERCENTAGE') {
    return `(${axis === 'x' ? 'main_w' : 'main_h'}*${value}/100)`;
  }
  return String(value);
}

/** numeric pixel value, or percentage of a reference dimension expression. */
function dimensionExpression(value: number, isPercentage: boolean, reference: string): string {
  return isPercentage ? `${reference}*${value}/100` : String(value);
}

/**
 * Linear interpolation of an overlay coordinate between two positions over the
 * [ts,te] window: before ts hold x0, after te hold x1, else interpolate.
 */
function linearInterpolate(startValue: string, endValue: string, startTime: number, endTime: number): string {
  const startText = startTime.toFixed(3);
  const endText = endTime.toFixed(3);
  return `if(lt(t,${startText}),${startValue},if(gt(t,${endText}),${endValue},${startValue}+(${endValue}-(${startValue}))*(t-${startText})/(${endTime - startTime})))`;
}

export const coverage: CoverageDecl = {
  'VideoOverlay.Input': handled(),
  'VideoOverlay.Crop': handled('crop on the overlay source'),
  'VideoOverlay.InitialPosition': handled('scale + overlay x/y'),
  'VideoOverlay.Playback': handled('REPEAT -> -stream_loop -1 + overlay shortest=1; ONCE -> overlay eof_action=pass'),
  'VideoOverlay.StartTimecode': handled("overlay enable='between(t,...)'"),
  'VideoOverlay.EndTimecode': handled("overlay enable='between(t,...)'"),
  'VideoOverlay.Transitions': handled('animated overlay x/y via t-dependent expressions'),

  'VideoOverlayInput.FileInput': handled('dedicated -i overlay input (own decode thread)'),
  'VideoOverlayInput.InputClippings': handled('input -ss + trim end (first clip)'),
  'VideoOverlayInput.TimecodeSource': handled('overlay clip timecodes treated as offsets (warned)'),
  'VideoOverlayInput.TimecodeStart': handled('overlay clip timecode anchor'),
  'VideoOverlayInput.AudioSelectors': unsupported(
    'audio from a video overlay is not mixable through the overlay filter; only video is composited',
  ),

  'VideoOverlayInputClipping.StartTimecode': handled('input -ss'),
  'VideoOverlayInputClipping.EndTimecode': handled('trim=end on the overlay source'),

  'VideoOverlayCrop.Width': handled('crop width'),
  'VideoOverlayCrop.Height': handled('crop height'),
  'VideoOverlayCrop.X': handled('crop x'),
  'VideoOverlayCrop.Y': handled('crop y'),
  'VideoOverlayCrop.Unit': handled('pixels vs percentage of overlay frame'),

  'VideoOverlayPosition.Width': handled('scale width'),
  'VideoOverlayPosition.Height': handled('scale height'),
  'VideoOverlayPosition.XPosition': handled('overlay x'),
  'VideoOverlayPosition.YPosition': handled('overlay y'),
  'VideoOverlayPosition.Unit': handled('pixels vs percentage of base frame'),
  'VideoOverlayPosition.Opacity': handled('colorchannelmixer=aa on the overlay source'),

  'VideoOverlayTransition.StartTimecode': handled('transition animation start'),
  'VideoOverlayTransition.EndTimecode': handled('transition animation end'),
  'VideoOverlayTransition.EndPosition': handled('transition target x/y'),
};
