/**
 * VP9 -> libvpx-vp9.
 */
import type { VideoDescription, Vp9Settings } from '@aws-sdk/client-mediaconvert';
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

export function buildVp9(
  vp9Settings: Vp9Settings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'libvpx-vp9']];
  const filters: string[] = [];

  const framerateResult = framerateArgs(vp9Settings, jobContext, path);
  filters.push(...framerateResult.filters);
  filters.push(...parArgs(vp9Settings));

  // VP9 in MediaConvert is VBR only.
  if (vp9Settings.Bitrate) codecArgs.push(['b:v', String(vp9Settings.Bitrate)]);
  if (vp9Settings.MaxBitrate) codecArgs.push(['maxrate:v', String(vp9Settings.MaxBitrate)]);
  if (vp9Settings.HrdBufferSize) codecArgs.push(['bufsize:v', String(vp9Settings.HrdBufferSize)]);

  // Console default GopSize: 90 frames.
  // H2: honor GopSizeUnits when the job supplies it (typed model omits it, but
  // raw MediaConvert jobs may set GopSize in SECONDS) instead of hardcoding FRAMES.
  const vp9GopUnits = (vp9Settings as { GopSizeUnits?: string }).GopSizeUnits;
  const keyint = gopKeyint(vp9Settings.GopSize ?? 90, vp9GopUnits ?? 'FRAMES', framerateResult, jobContext, path);
  if (keyint !== null) codecArgs.push(['g:v', String(keyint)]);

  // Console default QualityTuningLevel: MULTI_PASS (two-pass encode).
  let twoPass: VideoCodecOut['twoPass'];
  const qualityTuningLevel = vp9Settings.QualityTuningLevel ?? 'MULTI_PASS';
  if (qualityTuningLevel === 'MULTI_PASS' || qualityTuningLevel === 'MULTI_PASS_HQ') {
    twoPass = { mode: 'libvpx', logId: outputId };
    if (qualityTuningLevel === 'MULTI_PASS_HQ') codecArgs.push(['quality:v', 'best']);
  } else {
    codecArgs.push(['quality:v', 'good']);
  }

  return { codecArgs, filters, twoPass };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('Vp9Settings'),
  ...parCoverage('Vp9Settings'),
  'Vp9Settings.Bitrate': handled('-b:v'),
  'Vp9Settings.GopSize': handled('-g'),
  'Vp9Settings.HrdBufferSize': handled('-bufsize:v'),
  'Vp9Settings.MaxBitrate': handled('-maxrate:v'),
  'Vp9Settings.QualityTuningLevel': handled('two-pass + -quality'),
  'Vp9Settings.RateControlMode': handled('VBR (-b:v)'),
};
