/**
 * UNCOMPRESSED -> rawvideo (4:2:0/4:4:4) or v210 (10-bit 4:2:2).
 */
import type { UncompressedSettings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import {
  framerateArgs,
  framerateCoverage,
  interlaceArgs,
  interlaceCoverage,
  slowPalFilters,
} from '@build/codecs/video/common';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function buildUncompressed(
  uncompressedSettings: UncompressedSettings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [];
  const filters: string[] = [];

  const framerateResult = framerateArgs(uncompressedSettings, jobContext, path);
  filters.push(...framerateResult.filters);
  // Uncompressed: no DCT at all; field order set via container flags only.
  const interlaceResult = interlaceArgs(uncompressedSettings, jobContext, path, { skipDctFlags: true });
  filters.push(...interlaceResult.filters);
  codecArgs.push(...interlaceResult.codecArgs);
  filters.push(...slowPalFilters(uncompressedSettings.SlowPal, jobContext, path));

  // Fourcc selects the chroma layout / encoder.
  // NOTE: ffmpeg's mov muxer cannot write planar-YUV rawvideo readably (it warns
  // "yuv420p rawvideo cannot be written to mov, output file will be unreadable"
  // and only supports packed tags like 2vuy/yuv2). MediaConvert writes a proper
  // I420/I444-tagged planar track with its own muxer, which we cannot reproduce
  // with ffmpeg for MOV — the output exists but ffprobe rejects it. Left as the
  // faithful pix_fmt; a packed format would change chroma and still not match.
  switch (uncompressedSettings.Fourcc) {
    case 'I420':
      codecArgs.unshift(['c:v', 'rawvideo'], ['pix_fmt:v', 'yuv420p']);
      break;
    case 'I444':
      codecArgs.unshift(['c:v', 'rawvideo'], ['pix_fmt:v', 'yuv444p']);
      break;
    case 'I422':
    default:
      // 10-bit 4:2:2 uncompressed is the v210 codec
      codecArgs.unshift(['c:v', 'v210']);
      break;
  }

  return { codecArgs, filters };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('UncompressedSettings'),
  ...interlaceCoverage('UncompressedSettings'),
  'UncompressedSettings.Fourcc': handled('rawvideo pix_fmt (I420/I444) or v210 (I422)'),
  'UncompressedSettings.SlowPal': handled('setpts retime + fps=25'),
};
