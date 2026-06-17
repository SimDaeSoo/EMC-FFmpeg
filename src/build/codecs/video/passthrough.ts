/**
 * PASSTHROUGH (Codec === 'PASSTHROUGH' or PassthroughSettings present) -> copy.
 */
import type { PassthroughSettings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { unsupported, type CoverageDecl } from '@registry/helpers';

export function buildPassthrough(
  passthroughSettings: PassthroughSettings | undefined,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  return { codecArgs: [['c:v', 'copy']], filters: [] };
}

export const coverage: CoverageDecl = {
  // Frame-accurate IDR/I-frame clipping during stream copy is not expressible:
  // ffmpeg's -ss on a copy stream cuts at the nearest preceding keyframe only,
  // and the choice between "nearest IDR" vs "nearest I-frame" cannot be steered.
  'PassthroughSettings.FrameControl': unsupported(
    'frame-accurate IDR/I-frame clip selection during stream copy is not controllable in ffmpeg (-ss on copy snaps to the prior keyframe)',
  ),
  'PassthroughSettings.VideoSelectorMode': unsupported(
    'AUTO highest-bitrate vs REMUX_ALL multi-stream passthrough selection requires per-stream bitrate probing not available in the ffmpeg CLI',
  ),
};
