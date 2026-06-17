/**
 * AVC_INTRA -> libx264, intra-only (Panasonic AVC-Intra).
 *
 * AVC-Intra is all-intra H.264 4:2:2 10-bit with class-defined bitrates. We
 * approximate with libx264 high422 profile, keyint=1 (all I-frames), and the
 * nominal class bitrate. True AVC-Intra conformance (SMPTE RDD / Panasonic
 * signaling) is not guaranteed.
 */
import type { AvcIntraSettings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import { framerateArgs, framerateCoverage, interlaceArgs, interlaceCoverage, slowPalFilters } from '@build/codecs/video/common';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

// Nominal AVC-Intra bitrates (bits/s) at HD; CLASS_50 ~ 50, 100 ~ 100, 200 ~ 200.
const CLASS_BITRATE: Record<string, number> = {
  CLASS_50: 50_000_000,
  CLASS_100: 100_000_000,
  CLASS_200: 200_000_000,
  CLASS_4K_2K: 200_000_000,
};

export function buildAvcIntra(
  avcIntraSettings: AvcIntraSettings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'libx264']];
  const filters: string[] = [];
  const x264Params: string[] = ['keyint=1']; // all-intra

  const framerateResult = framerateArgs(avcIntraSettings, jobContext, path);
  filters.push(...framerateResult.filters);
  // AVC-Intra is all-intra / frame-based: no MPEG-style field DCT flags.
  const interlaceResult = interlaceArgs(avcIntraSettings, jobContext, path, { skipDctFlags: true });
  filters.push(...interlaceResult.filters);
  codecArgs.push(...interlaceResult.codecArgs);
  filters.push(...slowPalFilters(avcIntraSettings.SlowPal, jobContext, path));

  // AVC-Intra is 4:2:2 10-bit (CLASS_50 is 4:2:0 8-bit, but high422 is a safe superset)
  const avcIntraClass = avcIntraSettings.AvcIntraClass ?? 'CLASS_100';
  if (avcIntraClass === 'CLASS_50') {
    codecArgs.push(['profile:v', 'high'], ['pix_fmt:v', 'yuv420p']);
  } else {
    codecArgs.push(['profile:v', 'high422'], ['pix_fmt:v', 'yuv422p10le']);
  }
  const bitrate = CLASS_BITRATE[avcIntraClass];
  codecArgs.push(['b:v', String(bitrate)], ['maxrate:v', String(bitrate)], ['bufsize:v', String(bitrate)]);

  // 4K/2K multi-pass tuning
  let twoPass: VideoCodecOut['twoPass'];
  if (avcIntraClass === 'CLASS_4K_2K' && avcIntraSettings.AvcIntraUhdSettings?.QualityTuningLevel === 'MULTI_PASS') {
    twoPass = { mode: 'generic', logId: outputId };
  }

  codecArgs.push(['preset:v', 'slow']);
  codecArgs.push(['x264-params:v', x264Params.join(':')]);

  jobContext.warn(
    `${path}.AvcIntraClass`,
    'AVC-Intra approximated with libx264 all-intra (keyint=1) at the nominal class bitrate; Panasonic/SMPTE AVC-Intra signaling and exact rate constraints are not reproduced.',
    'partial',
  );

  return { codecArgs, filters, twoPass };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('AvcIntraSettings'),
  ...interlaceCoverage('AvcIntraSettings'),
  'AvcIntraSettings.AvcIntraClass': handled('class -> nominal bitrate + profile/pix_fmt'),
  'AvcIntraSettings.AvcIntraUhdSettings': handled(),
  'AvcIntraSettings.SlowPal': handled('setpts retime + fps=25'),
  'AvcIntraSettings.PerFrameMetrics': {
    status: 'unsupported',
    reason: 'per-frame quality metric reporting is a MediaConvert analysis feature, not an encode parameter',
  },

  'AvcIntraUhdSettings.QualityTuningLevel': handled('two-pass when MULTI_PASS'),
};
