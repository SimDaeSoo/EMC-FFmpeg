/**
 * VC3 (DNxHD) -> dnxhd encoder.
 *
 * VC3 classes define a chroma/bit-depth and a nominal bitrate. Plain DNxHD only
 * accepts a fixed (resolution, fps, bitrate) table, so a non-standard size or
 * frame rate fails to open the encoder. We instead emit the resolution- and
 * frame-rate-independent DNxHR profile that matches the class's chroma/depth
 * (ffprobe still reports codec dnxhd/vc3), which encodes any geometry.
 */
import type { Vc3Settings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import { framerateArgs, framerateCoverage, interlaceArgs, interlaceCoverage, slowPalFilters } from '@build/codecs/video/common';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

// Class -> [DNxHR profile, pix_fmt]. DNxHR is geometry/fps-independent (unlike
// plain DNxHD's fixed bitrate table): SQ ~ 145, HQ ~ 220 (8-bit 4:2:2), HQX ~
// 220x (10-bit 4:2:2).
const CLASS: Record<string, [string, string]> = {
  CLASS_145_8BIT: ['dnxhr_sq', 'yuv422p'],
  CLASS_220_8BIT: ['dnxhr_hq', 'yuv422p'],
  CLASS_220_10BIT: ['dnxhr_hqx', 'yuv422p10le'],
};

export function buildVc3(
  vc3Settings: Vc3Settings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'dnxhd']];
  const filters: string[] = [];

  const framerateResult = framerateArgs(vc3Settings, jobContext, path);
  filters.push(...framerateResult.filters);
  // DNxHD is frame-based: no MPEG-style field DCT flags.
  const interlaceResult = interlaceArgs(vc3Settings, jobContext, path, { skipDctFlags: true });
  filters.push(...interlaceResult.filters);
  codecArgs.push(...interlaceResult.codecArgs);
  filters.push(...slowPalFilters(vc3Settings.SlowPal, jobContext, path));

  const vc3Class = vc3Settings.Vc3Class ?? 'CLASS_220_8BIT';
  // H3: guard against unknown/future class enums so a missing map entry does not
  // crash on destructuring `undefined`; fall back to CLASS_220_8BIT.
  const classEntry = CLASS[vc3Class] ?? CLASS.CLASS_220_8BIT;
  if (!CLASS[vc3Class]) {
    jobContext.warn(`${path}.Vc3Class`, `Unknown VC3 class ${vc3Class}; falling back to CLASS_220_8BIT.`, 'note');
  }
  const [profile, pixFmt] = classEntry;
  codecArgs.push(['profile:v', profile], ['pix_fmt:v', pixFmt]);

  jobContext.warn(
    `${path}.Vc3Class`,
    `VC3 class ${vc3Class} mapped to DNxHR profile ${profile} (${pixFmt}); DNxHR encodes any resolution/frame rate, approximating the class's nominal DNxHD bitrate.`,
    'note',
  );

  return { codecArgs, filters };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('Vc3Settings'),
  ...interlaceCoverage('Vc3Settings'),
  'Vc3Settings.Vc3Class': handled('class -> DNxHR profile + pix_fmt'),
  'Vc3Settings.SlowPal': handled('setpts retime + fps=25'),
};
