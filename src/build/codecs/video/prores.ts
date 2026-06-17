/**
 * PRORES -> prores_ks.
 */
import type { ProresSettings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import {
  framerateArgs,
  framerateCoverage,
  interlaceArgs,
  interlaceCoverage,
  parArgs,
  parCoverage,
  slowPalFilters,
} from '@build/codecs/video/common';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

// CodecProfile -> [prores_ks profile int, default pix_fmt]
const PROFILE: Record<string, [string, string]> = {
  APPLE_PRORES_422_PROXY: ['0', 'yuv422p10le'],
  APPLE_PRORES_422_LT: ['1', 'yuv422p10le'],
  APPLE_PRORES_422: ['2', 'yuv422p10le'],
  APPLE_PRORES_422_HQ: ['3', 'yuv422p10le'],
  APPLE_PRORES_4444: ['4', 'yuva444p10le'],
  APPLE_PRORES_4444_XQ: ['5', 'yuva444p10le'],
};

export function buildProres(
  proresSettings: ProresSettings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'prores_ks']];
  const filters: string[] = [];

  const framerateResult = framerateArgs(proresSettings, jobContext, path);
  filters.push(...framerateResult.filters);
  filters.push(...parArgs(proresSettings));
  // ProRes is a frame-based codec: interlacing is signalled via container
  // field-order flags only. MPEG-style +ildct+ilme cause comb artifacts.
  const interlaceResult = interlaceArgs(proresSettings, jobContext, path, { skipDctFlags: true });
  filters.push(...interlaceResult.filters);
  codecArgs.push(...interlaceResult.codecArgs);
  filters.push(...slowPalFilters(proresSettings.SlowPal, jobContext, path));

  // ---- profile / pix_fmt ---------------------------------------------------
  const profile = proresSettings.CodecProfile ?? 'APPLE_PRORES_422';
  // H3: guard against unknown/future profile enums so a missing map entry
  // does not crash on `undefined[1]`; fall back to standard 422.
  const profileEntry = PROFILE[profile] ?? PROFILE.APPLE_PRORES_422;
  if (!PROFILE[profile]) {
    jobContext.warn(`${path}.CodecProfile`, `Unknown ProRes profile ${profile}; falling back to APPLE_PRORES_422.`, 'note');
  }
  let pixFmt = profileEntry[1];
  codecArgs.push(['profile:v', profileEntry[0]]);

  // ChromaSampling only applies to 4444/4444 XQ
  const is4444 = profile === 'APPLE_PRORES_4444' || profile === 'APPLE_PRORES_4444_XQ';
  if (proresSettings.ChromaSampling === 'SUBSAMPLE_TO_422' && is4444) {
    pixFmt = 'yuv422p10le';
  } else if (proresSettings.ChromaSampling === 'PRESERVE_444_SAMPLING' && is4444) {
    pixFmt = 'yuva444p10le';
  }
  codecArgs.push(['pix_fmt:v', pixFmt]);

  return { codecArgs, filters };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('ProresSettings'),
  ...parCoverage('ProresSettings'),
  ...interlaceCoverage('ProresSettings'),
  'ProresSettings.ChromaSampling': handled('pix_fmt 4:2:2 vs 4:4:4 for 4444 profiles'),
  'ProresSettings.CodecProfile': handled('-profile:v 0..5 + pix_fmt'),
  'ProresSettings.SlowPal': handled('setpts retime + fps=25'),
  'ProresSettings.PerFrameMetrics': {
    status: 'unsupported',
    reason: 'per-frame quality metric reporting is a MediaConvert analysis feature, not an encode parameter',
  },
};
