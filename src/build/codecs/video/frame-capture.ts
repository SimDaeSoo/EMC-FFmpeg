/**
 * FRAME_CAPTURE -> still-image output (mjpeg, written as a numbered sequence).
 *
 * Frame capture encodes the first frame, then one frame every
 * FramerateDenominator/FramerateNumerator seconds (e.g. 1/5 = every 5s), up to
 * MaxCaptures images. We emit the mjpeg encoder + the capture fps filter +
 * -frames:v. The container module owns the actual destination; we warn that it
 * must use an image2 sequence pattern (RAW container) for a multi-frame capture.
 */
import type { FrameCaptureSettings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function buildFrameCapture(
  frameCaptureSettings: FrameCaptureSettings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'mjpeg']];
  const filters: string[] = [];

  // capture rate: num/den frames per second (e.g. 1/5 fps = one frame every 5s)
  const numerator = frameCaptureSettings.FramerateNumerator ?? 1;
  const denominator = frameCaptureSettings.FramerateDenominator ?? 1;
  filters.push(`fps=${numerator}/${denominator}`);

  // JPEG quality: MediaConvert Quality (1..100, higher = better) -> qscale
  // (2..31, lower = better). Console default: 80.
  const quality = Math.max(1, Math.min(100, frameCaptureSettings.Quality ?? 80));
  codecArgs.push(['q:v', String(Math.max(2, Math.min(31, Math.round(31 - (quality / 100) * 29))))]);

  // Console default MaxCaptures: 10000000 (practically unlimited) -> omit.
  if (frameCaptureSettings.MaxCaptures !== undefined && frameCaptureSettings.MaxCaptures < 10_000_000) {
    codecArgs.push(['frames:v', String(frameCaptureSettings.MaxCaptures)]);
  }

  jobContext.warn(
    path,
    'Frame capture: set the output container to RAW so the destination is an image2 sequence pattern (e.g. out_%07d.jpg); a single .jpg destination only writes the first frame.',
    'note',
  );

  return { codecArgs, filters };
}

export const coverage: CoverageDecl = {
  'FrameCaptureSettings.FramerateNumerator': handled('fps filter numerator (capture rate)'),
  'FrameCaptureSettings.FramerateDenominator': handled('fps filter denominator (capture rate)'),
  'FrameCaptureSettings.MaxCaptures': handled('-frames:v (default 10000000 = unlimited, omitted)'),
  'FrameCaptureSettings.Quality': handled('-q:v (mjpeg qscale; default 80)'),
};
