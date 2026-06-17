/**
 * AV1 -> libsvtav1.
 */
import type { Av1Settings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import { framerateArgs, framerateCoverage, gopKeyint } from '@build/codecs/video/common';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

/** QvbrQualityLevel 1..10 -> SVT-AV1 CRF (0..63; lower = higher quality). */
function qvbrToCrf(level: number, fine: number): number {
  const clampedLevel = Math.min(10, Math.max(1, level + (fine || 0)));
  // level 1 -> ~55, level 10 -> ~19
  return Math.round(55 - ((clampedLevel - 1) / 9) * 36);
}

const AQ_MODE: Record<string, string> = {
  OFF: '0',
  LOW: '1',
  MEDIUM: '1',
  HIGH: '2',
  HIGHER: '2',
  MAX: '2',
};

export function buildAv1(
  av1Settings: Av1Settings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'libsvtav1']];
  const filters: string[] = [];
  const svtParams: string[] = [];

  const framerateResult = framerateArgs(av1Settings, jobContext, path);
  filters.push(...framerateResult.filters);

  // ---- bit depth -----------------------------------------------------------
  codecArgs.push(['pix_fmt:v', av1Settings.BitDepth === 'BIT_10' ? 'yuv420p10le' : 'yuv420p']);

  // ---- rate control (QVBR only) -------------------------------------------
  const qvbrSettings = av1Settings.QvbrSettings;
  const crf = qvbrToCrf(qvbrSettings?.QvbrQualityLevel ?? 7, qvbrSettings?.QvbrQualityLevelFineTune ?? 0);
  codecArgs.push(['crf:v', String(crf)]);
  if (av1Settings.MaxBitrate) {
    // SVT-AV1 capped CRF: mbr (max bitrate) in svtav1-params, in kbps.
    svtParams.push(`mbr=${Math.round(av1Settings.MaxBitrate / 1000)}`);
    jobContext.warn(
      `${path}.MaxBitrate`,
      'AV1 max bitrate applied as SVT-AV1 capped-CRF (mbr); the cap is approximate and requires a recent libsvtav1.',
      'partial',
    );
  }
  if (av1Settings.RateControlMode && av1Settings.RateControlMode !== 'QVBR') {
    jobContext.warn(
      `${path}.RateControlMode`,
      `MediaConvert only supports QVBR for AV1; treating ${av1Settings.RateControlMode} as QVBR.`,
      'note',
    );
  }

  // ---- GOP -----------------------------------------------------------------
  // console default GOP size for AV1 is 81 frames
  // H2: honor GopSizeUnits when the job supplies it (typed model omits it, but
  // raw MediaConvert jobs may set GopSize in SECONDS) instead of hardcoding FRAMES.
  const av1GopUnits = (av1Settings as { GopSizeUnits?: string }).GopSizeUnits;
  const keyint = gopKeyint(av1Settings.GopSize ?? 81, av1GopUnits ?? 'FRAMES', framerateResult, jobContext, path);
  if (keyint !== null) codecArgs.push(['g:v', String(keyint)]);

  // ---- adaptive quantization ----------------------------------------------
  if (av1Settings.AdaptiveQuantization) {
    svtParams.push(`aq-mode=${AQ_MODE[av1Settings.AdaptiveQuantization] ?? '2'}`);
  }
  // SpatialAdaptiveQuantization shares the SVT aq-mode knob with AdaptiveQuantization.
  if (av1Settings.SpatialAdaptiveQuantization === 'DISABLED' && !svtParams.some((param) => param.startsWith('aq-mode'))) {
    svtParams.push('aq-mode=0');
  }

  // ---- slices -> tile columns ---------------------------------------------
  if (av1Settings.Slices && av1Settings.Slices > 1) {
    const tileColumns = Math.max(0, Math.round(Math.log2(av1Settings.Slices)));
    svtParams.push(`tile-columns=${tileColumns}`);
    jobContext.warn(
      `${path}.Slices`,
      'AV1 has no slices; approximated with SVT-AV1 tile-columns (log2 of the requested slice count).',
      'partial',
    );
  }

  // ---- film grain synthesis ------------------------------------------------
  if (av1Settings.FilmGrainSynthesis === 'ENABLED') svtParams.push('film-grain=8');

  if (svtParams.length > 0) codecArgs.push(['svtav1-params:v', svtParams.join(':')]);

  return { codecArgs, filters };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('Av1Settings'),
  'Av1Settings.AdaptiveQuantization': handled('svtav1-params aq-mode'),
  'Av1Settings.BitDepth': handled('pix_fmt yuv420p / yuv420p10le'),
  'Av1Settings.FilmGrainSynthesis': handled('svtav1-params film-grain'),
  'Av1Settings.GopSize': handled('-g'),
  'Av1Settings.MaxBitrate': handled('svtav1-params mbr capped-CRF (approx)'),
  'Av1Settings.QvbrSettings': handled(),
  'Av1Settings.RateControlMode': handled('QVBR -> -crf'),
  'Av1Settings.Slices': handled('svtav1-params tile-columns approximation'),
  'Av1Settings.SpatialAdaptiveQuantization': handled('svtav1-params aq-mode'),
  'Av1Settings.NumberBFramesBetweenReferenceFrames': unsupported(
    'SVT-AV1 manages hierarchical references internally; explicit B-frame count is not exposed',
  ),
  'Av1Settings.PerFrameMetrics': unsupported(
    'per-frame quality metric reporting is a MediaConvert analysis feature, not an encode parameter',
  ),

  'Av1QvbrSettings.QvbrQualityLevel': handled('mapped to -crf'),
  'Av1QvbrSettings.QvbrQualityLevelFineTune': handled('refines the -crf mapping'),
};
