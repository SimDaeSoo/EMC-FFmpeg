import type { JobContext } from '@build/context';
import {
  framerateArgs,
  interlaceArgs,
  parArgs,
  type FramerateFields,
  type FramerateOut,
  type InterlaceFields,
  type ParFields,
} from '@build/shared/framerate';
import type { CoverageDecl } from '@registry/helpers';
import { handled } from '@registry/helpers';

export type { FramerateOut };

/**
 * Resolve the effective frame rate (frames per second) used for GOP-in-seconds
 * math, given the framerate helper result. Falls back to ctx.opts.assumeFramerate
 * and warns a note when the rate is unspecified.
 */
export function effectiveFps(
  framerateOut: FramerateOut,
  jobContext: JobContext,
  path: string,
): number {
  if (framerateOut.fps) {
    const [numerator, denominator] = framerateOut.fps.split('/').map(Number);
    if (numerator && denominator) return numerator / denominator;
  }
  if (!jobContext.timelineFpsFromProbe) {
    jobContext.warn(
      `${path}.GopSize`,
      `GOP size in seconds requires a known frame rate; assuming ${jobContext.timelineFps} fps (probe the input or set FramerateControl=SPECIFIED for an exact GOP).`,
      'note',
    );
  }
  return jobContext.timelineFps;
}

/**
 * Resolve GopSize/GopSizeUnits into a keyint (number of frames) for -g.
 * Returns null when the codec should let the encoder pick (AUTO / unspecified).
 */
export function gopKeyint(
  gopSize: number | undefined,
  gopSizeUnits: string | undefined,
  framerateOut: FramerateOut,
  jobContext: JobContext,
  path: string,
): number | null {
  if (gopSizeUnits === 'AUTO') return null;
  if (gopSize === undefined || gopSize <= 0) return null;
  if (gopSizeUnits === 'SECONDS') {
    return Math.max(1, Math.round(effectiveFps(framerateOut, jobContext, path) * gopSize));
  }
  // FRAMES (default)
  return Math.max(1, Math.round(gopSize));
}

/**
 * Slow PAL relabels 23.976/24 fps content to 25 fps. As a video-only
 * approximation we retime presentation timestamps and force 25 fps output.
 * Audio resampling is not handled here.
 */
export function slowPalFilters(
  slowPal: string | undefined,
  jobContext: JobContext,
  path: string,
): string[] {
  if (slowPal !== 'ENABLED') return [];
  jobContext.warn(
    `${path}.SlowPal`,
    'Slow PAL approximated by retiming video to 25 fps (setpts + fps=25). Audio is not resampled here; pair with an atempo on the audio side.',
    'partial',
  );
  return ['setpts=PTS*24000/25000', 'fps=25'];
}

/** Coverage for the FramerateControl family (one entry per interface). */
export function framerateCoverage(interfaceName: string): CoverageDecl {
  return {
    [`${interfaceName}.FramerateControl`]: handled('framerate helper'),
    [`${interfaceName}.FramerateConversionAlgorithm`]: handled('fps/framerate/minterpolate filter'),
    [`${interfaceName}.FramerateNumerator`]: handled('fps filter numerator'),
    [`${interfaceName}.FramerateDenominator`]: handled('fps filter denominator'),
  };
}

/** Coverage for the ParControl family. */
export function parCoverage(interfaceName: string): CoverageDecl {
  return {
    [`${interfaceName}.ParControl`]: handled('setsar filter'),
    [`${interfaceName}.ParNumerator`]: handled('setsar filter'),
    [`${interfaceName}.ParDenominator`]: handled('setsar filter'),
  };
}

/** Coverage for the InterlaceMode/Telecine/ScanTypeConversionMode family. */
export function interlaceCoverage(
  interfaceName: string,
  options: { telecine?: boolean; scanType?: boolean } = {},
): CoverageDecl {
  const coverage: CoverageDecl = {
    [`${interfaceName}.InterlaceMode`]: handled('tinterlace + setfield + interlaced flags'),
  };
  if (options.telecine !== false) coverage[`${interfaceName}.Telecine`] = handled('telecine filter (HARD); SOFT warns');
  if (options.scanType !== false) {
    coverage[`${interfaceName}.ScanTypeConversionMode`] = handled('interlace helper (INTERLACED_OPTIMIZE warns)');
  }
  return coverage;
}

// re-export the helper callers so codec modules import from one place
export { framerateArgs, interlaceArgs, parArgs };
export type { FramerateFields, InterlaceFields, ParFields };

