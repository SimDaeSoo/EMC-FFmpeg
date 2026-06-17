/**
 * VP8 -> libvpx.
 */
import type { VideoDescription, Vp8Settings } from '@aws-sdk/client-mediaconvert';
import {
  framerateArgs,
  framerateCoverage,
  gopKeyint,
  parArgs,
  parCoverage,
} from '@build/codecs/video/common';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function buildVp8(
  vp8Settings: Vp8Settings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'libvpx']];
  const filters: string[] = [];

  const framerateResult = framerateArgs(vp8Settings, jobContext, path);
  filters.push(...framerateResult.filters);
  filters.push(...parArgs(vp8Settings));

  // VP8 in MediaConvert is VBR only.
  if (vp8Settings.Bitrate) codecArgs.push(['b:v', String(vp8Settings.Bitrate)]);
  if (vp8Settings.MaxBitrate) codecArgs.push(['maxrate:v', String(vp8Settings.MaxBitrate)]);
  if (vp8Settings.HrdBufferSize) codecArgs.push(['bufsize:v', String(vp8Settings.HrdBufferSize)]);

  // Console default GopSize: 90 frames.
  // H2: honor GopSizeUnits when the job supplies it (the typed model omits the
  // field, but raw MediaConvert jobs may set GopSize in SECONDS) instead of
  // hardcoding FRAMES, which would otherwise emit e.g. -g 2 for a 2-second GOP.
  const vp8GopUnits = (vp8Settings as { GopSizeUnits?: string }).GopSizeUnits;
  const keyint = gopKeyint(vp8Settings.GopSize ?? 90, vp8GopUnits ?? 'FRAMES', framerateResult, jobContext, path);
  if (keyint !== null) codecArgs.push(['g:v', String(keyint)]);

  // Console default QualityTuningLevel: MULTI_PASS (two-pass encode).
  let twoPass: VideoCodecOut['twoPass'];
  const qualityTuningLevel = vp8Settings.QualityTuningLevel ?? 'MULTI_PASS';
  if (qualityTuningLevel === 'MULTI_PASS' || qualityTuningLevel === 'MULTI_PASS_HQ') {
    twoPass = { mode: 'libvpx', logId: outputId };
    if (qualityTuningLevel === 'MULTI_PASS_HQ') codecArgs.push(['quality:v', 'best']);
  } else {
    codecArgs.push(['quality:v', 'good']);
  }

  return { codecArgs, filters, twoPass };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('Vp8Settings'),
  ...parCoverage('Vp8Settings'),
  'Vp8Settings.Bitrate': handled('-b:v'),
  'Vp8Settings.GopSize': handled('-g'),
  'Vp8Settings.HrdBufferSize': handled('-bufsize:v'),
  'Vp8Settings.MaxBitrate': handled('-maxrate:v'),
  'Vp8Settings.QualityTuningLevel': handled('two-pass + -quality'),
  'Vp8Settings.RateControlMode': handled('VBR (-b:v)'),
};
