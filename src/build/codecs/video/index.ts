/**
 * VideoCodecSettings dispatch -> per-codec ffmpeg args.
 *
 * Each codec lives in its own module (h264.ts, h265.ts, ...) and exports both
 * a builder and a `coverage` fragment. This index dispatches on
 * VideoCodecSettings.Codec (falling back to whichever *Settings object is
 * present) and aggregates the per-codec coverage declarations.
 */
import type { VideoCodecSettings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg, TwoPassSpec } from '@types';

import { coverage as av1Cov, buildAv1 } from '@build/codecs/video/av1';
import { coverage as avcIntraCov, buildAvcIntra } from '@build/codecs/video/avc-intra';
import { coverage as bandwidthCov } from '@build/codecs/video/bandwidth-reduction';
import { buildFrameCapture, coverage as frameCaptureCov } from '@build/codecs/video/frame-capture';
import { buildGif, coverage as gifCov } from '@build/codecs/video/gif';
import { buildH264, coverage as h264Cov } from '@build/codecs/video/h264';
import { buildH265, coverage as h265Cov } from '@build/codecs/video/h265';
import { buildMpeg2, coverage as mpeg2Cov } from '@build/codecs/video/mpeg2';
import { buildPassthrough, coverage as passthroughCov } from '@build/codecs/video/passthrough';
import { buildProres, coverage as proresCov } from '@build/codecs/video/prores';
import { buildUncompressed, coverage as uncompressedCov } from '@build/codecs/video/uncompressed';
import { buildVc3, coverage as vc3Cov } from '@build/codecs/video/vc3';
import { buildVp8, coverage as vp8Cov } from '@build/codecs/video/vp8';
import { buildVp9, coverage as vp9Cov } from '@build/codecs/video/vp9';
import { buildXavc, coverage as xavcCov } from '@build/codecs/video/xavc';

export interface VideoCodecOut {
  codecArgs: KeyValueArg[];
  filters: string[];
  twoPass?: TwoPassSpec;
}

export function buildVideoCodec(
  videoCodecSettings: VideoCodecSettings | undefined,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  if (!videoCodecSettings) {
    jobContext.warn(path, 'No video CodecSettings provided; defaulting to libx264 with encoder defaults.', 'note');
    return { codecArgs: [['c:v', 'libx264']], filters: [] };
  }

  const codec = videoCodecSettings.Codec;

  switch (codec) {
    case 'H_264':
      return buildH264(videoCodecSettings.H264Settings ?? {}, videoDescription, jobContext, sourcePlan, outputId, `${path}.H264Settings`);
    case 'H_265':
      return buildH265(videoCodecSettings.H265Settings ?? {}, videoDescription, jobContext, sourcePlan, outputId, `${path}.H265Settings`);
    case 'MPEG2':
      return buildMpeg2(
        videoCodecSettings.Mpeg2Settings ?? {},
        videoDescription,
        jobContext,
        sourcePlan,
        outputId,
        `${path}.Mpeg2Settings`,
      );
    case 'PRORES':
      return buildProres(
        videoCodecSettings.ProresSettings ?? {},
        videoDescription,
        jobContext,
        sourcePlan,
        outputId,
        `${path}.ProresSettings`,
      );
    case 'AV1':
      return buildAv1(videoCodecSettings.Av1Settings ?? {}, videoDescription, jobContext, sourcePlan, outputId, `${path}.Av1Settings`);
    case 'AVC_INTRA':
      return buildAvcIntra(
        videoCodecSettings.AvcIntraSettings ?? {},
        videoDescription,
        jobContext,
        sourcePlan,
        outputId,
        `${path}.AvcIntraSettings`,
      );
    case 'VP8':
      return buildVp8(videoCodecSettings.Vp8Settings ?? {}, videoDescription, jobContext, sourcePlan, outputId, `${path}.Vp8Settings`);
    case 'VP9':
      return buildVp9(videoCodecSettings.Vp9Settings ?? {}, videoDescription, jobContext, sourcePlan, outputId, `${path}.Vp9Settings`);
    case 'VC3':
      return buildVc3(videoCodecSettings.Vc3Settings ?? {}, videoDescription, jobContext, sourcePlan, outputId, `${path}.Vc3Settings`);
    case 'XAVC':
      return buildXavc(videoCodecSettings.XavcSettings ?? {}, videoDescription, jobContext, sourcePlan, outputId, `${path}.XavcSettings`);
    case 'UNCOMPRESSED':
      return buildUncompressed(
        videoCodecSettings.UncompressedSettings ?? {},
        videoDescription,
        jobContext,
        sourcePlan,
        outputId,
        `${path}.UncompressedSettings`,
      );
    case 'GIF':
      return buildGif(videoCodecSettings.GifSettings ?? {}, videoDescription, jobContext, sourcePlan, outputId, `${path}.GifSettings`);
    case 'FRAME_CAPTURE':
      return buildFrameCapture(
        videoCodecSettings.FrameCaptureSettings ?? {},
        videoDescription,
        jobContext,
        sourcePlan,
        outputId,
        `${path}.FrameCaptureSettings`,
      );
    case 'PASSTHROUGH':
      return buildPassthrough(
        videoCodecSettings.PassthroughSettings,
        videoDescription,
        jobContext,
        sourcePlan,
        outputId,
        `${path}.PassthroughSettings`,
      );
  }

  // No Codec discriminator: fall back to whichever *Settings object is present.
  if (videoCodecSettings.H264Settings)
    return buildH264(videoCodecSettings.H264Settings, videoDescription, jobContext, sourcePlan, outputId, `${path}.H264Settings`);
  if (videoCodecSettings.H265Settings)
    return buildH265(videoCodecSettings.H265Settings, videoDescription, jobContext, sourcePlan, outputId, `${path}.H265Settings`);
  if (videoCodecSettings.Mpeg2Settings)
    return buildMpeg2(videoCodecSettings.Mpeg2Settings, videoDescription, jobContext, sourcePlan, outputId, `${path}.Mpeg2Settings`);
  if (videoCodecSettings.ProresSettings)
    return buildProres(videoCodecSettings.ProresSettings, videoDescription, jobContext, sourcePlan, outputId, `${path}.ProresSettings`);
  if (videoCodecSettings.Av1Settings)
    return buildAv1(videoCodecSettings.Av1Settings, videoDescription, jobContext, sourcePlan, outputId, `${path}.Av1Settings`);
  if (videoCodecSettings.AvcIntraSettings)
    return buildAvcIntra(
      videoCodecSettings.AvcIntraSettings,
      videoDescription,
      jobContext,
      sourcePlan,
      outputId,
      `${path}.AvcIntraSettings`,
    );
  if (videoCodecSettings.Vp8Settings)
    return buildVp8(videoCodecSettings.Vp8Settings, videoDescription, jobContext, sourcePlan, outputId, `${path}.Vp8Settings`);
  if (videoCodecSettings.Vp9Settings)
    return buildVp9(videoCodecSettings.Vp9Settings, videoDescription, jobContext, sourcePlan, outputId, `${path}.Vp9Settings`);
  if (videoCodecSettings.Vc3Settings)
    return buildVc3(videoCodecSettings.Vc3Settings, videoDescription, jobContext, sourcePlan, outputId, `${path}.Vc3Settings`);
  if (videoCodecSettings.XavcSettings)
    return buildXavc(videoCodecSettings.XavcSettings, videoDescription, jobContext, sourcePlan, outputId, `${path}.XavcSettings`);
  if (videoCodecSettings.UncompressedSettings)
    return buildUncompressed(
      videoCodecSettings.UncompressedSettings,
      videoDescription,
      jobContext,
      sourcePlan,
      outputId,
      `${path}.UncompressedSettings`,
    );
  if (videoCodecSettings.GifSettings)
    return buildGif(videoCodecSettings.GifSettings, videoDescription, jobContext, sourcePlan, outputId, `${path}.GifSettings`);
  if (videoCodecSettings.FrameCaptureSettings)
    return buildFrameCapture(
      videoCodecSettings.FrameCaptureSettings,
      videoDescription,
      jobContext,
      sourcePlan,
      outputId,
      `${path}.FrameCaptureSettings`,
    );
  if (videoCodecSettings.PassthroughSettings)
    return buildPassthrough(
      videoCodecSettings.PassthroughSettings,
      videoDescription,
      jobContext,
      sourcePlan,
      outputId,
      `${path}.PassthroughSettings`,
    );

  jobContext.warn(path, `Unrecognized video codec "${String(codec)}"; defaulting to libx264.`, 'note');
  return { codecArgs: [['c:v', 'libx264']], filters: [] };
}

export const coverage: CoverageDecl = {
  'VideoCodecSettings.Codec': handled('selects the encoder dispatch'),
  'VideoCodecSettings.H264Settings': handled(),
  'VideoCodecSettings.H265Settings': handled(),
  'VideoCodecSettings.Mpeg2Settings': handled(),
  'VideoCodecSettings.ProresSettings': handled(),
  'VideoCodecSettings.Av1Settings': handled(),
  'VideoCodecSettings.AvcIntraSettings': handled(),
  'VideoCodecSettings.Vp8Settings': handled(),
  'VideoCodecSettings.Vp9Settings': handled(),
  'VideoCodecSettings.Vc3Settings': handled(),
  'VideoCodecSettings.XavcSettings': handled(),
  'VideoCodecSettings.UncompressedSettings': handled(),
  'VideoCodecSettings.GifSettings': handled(),
  'VideoCodecSettings.FrameCaptureSettings': handled(),
  'VideoCodecSettings.PassthroughSettings': handled(),
  ...h264Cov,
  ...h265Cov,
  ...mpeg2Cov,
  ...proresCov,
  ...av1Cov,
  ...avcIntraCov,
  ...vp8Cov,
  ...vp9Cov,
  ...vc3Cov,
  ...xavcCov,
  ...uncompressedCov,
  ...gifCov,
  ...frameCaptureCov,
  ...passthroughCov,
  ...bandwidthCov,
};
