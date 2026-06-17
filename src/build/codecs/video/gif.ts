/**
 * GIF -> gif encoder.
 */
import type { GifSettings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import { framerateArgs, framerateCoverage } from '@build/codecs/video/common';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function buildGif(
  gifSettings: GifSettings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'gif']];
  const filters: string[] = [];
  const framerateResult = framerateArgs(gifSettings, jobContext, path);
  filters.push(...framerateResult.filters);
  return { codecArgs, filters };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('GifSettings'),
};
