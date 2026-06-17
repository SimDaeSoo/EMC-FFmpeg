/**
 * BandwidthReductionFilter (H.264 / H.265) is a proprietary MediaConvert
 * pre-filter that lowers bitrate with little perceptual loss. We approximate it
 * with a light hqdn3d denoise (the dominant effect) plus optional unsharp when
 * Sharpening is requested, and always warn that this is an approximation.
 */
import type { BandwidthReductionFilter } from '@aws-sdk/client-mediaconvert';
import type { JobContext } from '@build/context';
import { handled, type CoverageDecl } from '@registry/helpers';

const DENOISE: Record<string, string> = {
  // luma_spatial:chroma_spatial:luma_tmp:chroma_tmp
  OFF: '',
  LOW: 'hqdn3d=1:1:2:2',
  MEDIUM: 'hqdn3d=2:1.5:3:3',
  AUTO: 'hqdn3d=2:1.5:3:3',
  HIGH: 'hqdn3d=4:3:6:6',
};

const SHARPEN: Record<string, string> = {
  OFF: '',
  LOW: 'unsharp=5:5:0.3:5:5:0',
  MEDIUM: 'unsharp=5:5:0.6:5:5:0',
  HIGH: 'unsharp=5:5:1.0:5:5:0',
};

export function bandwidthReductionFilters(
  bandwidthReductionFilter: BandwidthReductionFilter,
  jobContext: JobContext,
  path: string,
): string[] {
  const filterStrings: string[] = [];
  const denoise = DENOISE[bandwidthReductionFilter.Strength ?? 'AUTO'];
  if (denoise) filterStrings.push(denoise);
  const sharpen = SHARPEN[bandwidthReductionFilter.Sharpening ?? 'OFF'];
  if (sharpen) filterStrings.push(sharpen);
  if (filterStrings.length > 0) {
    jobContext.warn(
      path,
      'Bandwidth reduction filter approximated with hqdn3d denoise (+unsharp when sharpening is set); MediaConvert uses a proprietary perceptual pre-filter.',
      'partial',
    );
  }
  return filterStrings;
}

export const coverage: CoverageDecl = {
  'BandwidthReductionFilter.Strength': handled('hqdn3d denoise strength'),
  'BandwidthReductionFilter.Sharpening': handled('unsharp approximation'),
};
