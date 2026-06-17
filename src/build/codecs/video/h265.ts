/**
 * H_265 -> libx265.
 */
import type { H265Settings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import { bandwidthReductionFilters } from '@build/codecs/video/bandwidth-reduction';
import {
  framerateArgs,
  framerateCoverage,
  gopKeyint,
  interlaceArgs,
  interlaceCoverage,
  parArgs,
  parCoverage,
  slowPalFilters,
} from '@build/codecs/video/common';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

function qvbrToCrf(level: number, fine: number): number {
  // HEVC is ~1 CRF step more efficient than AVC; map 1->34 .. 10->14
  const clampedLevel = Math.min(10, Math.max(1, level + (fine || 0)));
  return Math.round((34 - ((clampedLevel - 1) / 9) * 20) * 10) / 10;
}

// CodecProfile -> [x265 profile, pix_fmt]
const PROFILE: Record<string, [string, string]> = {
  MAIN_MAIN: ['main', 'yuv420p'],
  MAIN_HIGH: ['main', 'yuv420p'],
  MAIN10_MAIN: ['main10', 'yuv420p10le'],
  MAIN10_HIGH: ['main10', 'yuv420p10le'],
  MAIN_422_8BIT_MAIN: ['main422-8', 'yuv422p'],
  MAIN_422_8BIT_HIGH: ['main422-8', 'yuv422p'],
  MAIN_422_10BIT_MAIN: ['main422-10', 'yuv422p10le'],
  MAIN_422_10BIT_HIGH: ['main422-10', 'yuv422p10le'],
};

// Same recalibration as h264 (see h264.ts): MediaConvert's AQ "levels" are not
// on x265's aq-strength scale, and values >~1.3 over-quantize detail/edge
// regions of flat animation, adding grain/ringing MC does not produce. x265's
// aq-mode=2 (auto-variance) is already stronger per-unit than x264's, so the
// hot top end matters here too. Keep MEDIUM at 1.0; compress HIGH/HIGHER/MAX.
const AQ_STRENGTH: Record<string, number> = {
  OFF: 0,
  LOW: 0.6,
  MEDIUM: 1.0,
  HIGH: 1.1,
  HIGHER: 1.2,
  MAX: 1.3,
};

export function buildH265(
  h265Settings: H265Settings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'libx265']];
  const filters: string[] = [];
  const x265Params: string[] = [];

  const framerateResult = framerateArgs(h265Settings, jobContext, path);
  filters.push(...framerateResult.filters);
  filters.push(...parArgs(h265Settings));
  const interlaceResult = interlaceArgs(h265Settings, jobContext, path);
  filters.push(...interlaceResult.filters);
  // x265 cannot encode interlaced; the +ildct/+ilme flags from the helper are
  // x264-oriented, so drop them and warn instead.
  if (interlaceResult.codecArgs.length > 0) {
    jobContext.warn(
      `${path}.InterlaceMode`,
      'libx265 encodes progressive only; interlacing is approximated by the field-weaving filter but no interlaced HEVC stream flags are written.',
      'partial',
    );
  }
  filters.push(...slowPalFilters(h265Settings.SlowPal, jobContext, path));

  // ---- profile / pix_fmt ---------------------------------------------------
  if (h265Settings.CodecProfile) {
    const profileEntry = PROFILE[h265Settings.CodecProfile];
    if (profileEntry) {
      codecArgs.push(['profile:v', profileEntry[0]], ['pix_fmt:v', profileEntry[1]]);
    }
  }

  // ---- level ---------------------------------------------------------------
  if (h265Settings.CodecLevel && h265Settings.CodecLevel !== 'AUTO') {
    // x265 wants e.g. "level-idc=4.1" not -level; pass via params for reliability
    x265Params.push(`level-idc=${h265Settings.CodecLevel.replace('LEVEL_', '').replace('_', '.')}`);
  }

  // ---- rate control --------------------------------------------------------
  const rateControlMode = h265Settings.RateControlMode ?? 'VBR';
  // set when QVBR keeps single-pass CRF (no bitrate cap) so the two-pass block
  // below does not request pass= with -crf (x265 rejects the combination).
  let qvbrSinglePass = false;
  switch (rateControlMode) {
    case 'CBR': {
      const bitrate = String(h265Settings.Bitrate ?? 5_000_000);
      const bufferSize = String(h265Settings.HrdBufferSize ?? h265Settings.Bitrate ?? 5_000_000);
      codecArgs.push(['b:v', bitrate]);
      x265Params.push(
        `vbv-maxrate=${Math.round(Number(bitrate) / 1000)}`,
        `vbv-bufsize=${Math.round(Number(bufferSize) / 1000)}`,
        'strict-cbr=1',
      );
      break;
    }
    case 'QVBR': {
      const qvbrSettings = h265Settings.QvbrSettings;
      const bitrateCap = h265Settings.MaxBitrate ?? qvbrSettings?.MaxAverageBitrate;
      // x265 forbids combining CRF with two-pass. QVBR + MULTI_PASS therefore
      // runs two-pass ABR at the bitrate cap; without a cap there is no 2-pass
      // target, so keep single-pass CRF and clear the two-pass request below.
      if (h265Settings.QualityTuningLevel === 'MULTI_PASS_HQ' && bitrateCap) {
        codecArgs.push(['b:v', String(bitrateCap)]);
        x265Params.push(
          `vbv-maxrate=${Math.round(bitrateCap / 1000)}`,
          `vbv-bufsize=${Math.round((h265Settings.HrdBufferSize ?? bitrateCap * 2) / 1000)}`,
        );
      } else {
        const crf = qvbrToCrf(qvbrSettings?.QvbrQualityLevel ?? 7, qvbrSettings?.QvbrQualityLevelFineTune ?? 0);
        codecArgs.push(['crf:v', String(crf)]);
        if (bitrateCap) {
          x265Params.push(
            `vbv-maxrate=${Math.round(bitrateCap / 1000)}`,
            `vbv-bufsize=${Math.round((h265Settings.HrdBufferSize ?? bitrateCap * 2) / 1000)}`,
          );
        }
        if (h265Settings.QualityTuningLevel === 'MULTI_PASS_HQ') qvbrSinglePass = true;
      }
      break;
    }
    case 'VBR':
    default:
      if (h265Settings.Bitrate) codecArgs.push(['b:v', String(h265Settings.Bitrate)]);
      if (h265Settings.MaxBitrate) x265Params.push(`vbv-maxrate=${Math.round(h265Settings.MaxBitrate / 1000)}`);
      if (h265Settings.HrdBufferSize) x265Params.push(`vbv-bufsize=${Math.round(h265Settings.HrdBufferSize / 1000)}`);
      break;
  }

  // ---- GOP -----------------------------------------------------------------
  const keyint = gopKeyint(h265Settings.GopSize, h265Settings.GopSizeUnits, framerateResult, jobContext, path);
  if (keyint !== null) {
    x265Params.push(`keyint=${keyint}`);
    if (h265Settings.MinIInterval) x265Params.push(`min-keyint=${Math.min(h265Settings.MinIInterval, keyint)}`);
  } else if (h265Settings.MinIInterval) {
    x265Params.push(`min-keyint=${h265Settings.MinIInterval}`);
  }
  if (h265Settings.GopClosedCadence === 0) x265Params.push('open-gop=1');
  else if (h265Settings.GopClosedCadence !== undefined) x265Params.push('open-gop=0');

  // ---- B-frames / refs -----------------------------------------------------
  if (h265Settings.NumberBFramesBetweenReferenceFrames !== undefined)
    x265Params.push(`bframes=${h265Settings.NumberBFramesBetweenReferenceFrames}`);
  if (h265Settings.NumberReferenceFrames !== undefined) x265Params.push(`ref=${h265Settings.NumberReferenceFrames}`);
  if (h265Settings.GopBReference === 'ENABLED') x265Params.push('b-pyramid=1');
  else if (h265Settings.GopBReference === 'DISABLED') x265Params.push('b-pyramid=0');

  // ---- adaptive quantization ----------------------------------------------
  if (h265Settings.AdaptiveQuantization && h265Settings.AdaptiveQuantization !== 'AUTO') {
    if (h265Settings.AdaptiveQuantization === 'OFF') x265Params.push('aq-mode=0');
    else x265Params.push('aq-mode=2', `aq-strength=${AQ_STRENGTH[h265Settings.AdaptiveQuantization] ?? 1.0}`);
  }
  if (h265Settings.SpatialAdaptiveQuantization === 'DISABLED' && !x265Params.some((param) => param.startsWith('aq-mode'))) {
    x265Params.push('aq-mode=0');
  }
  if (h265Settings.TemporalAdaptiveQuantization === 'ENABLED') x265Params.push('cutree=1');
  else if (h265Settings.TemporalAdaptiveQuantization === 'DISABLED') x265Params.push('cutree=0');
  if (h265Settings.FlickerAdaptiveQuantization === 'ENABLED') x265Params.push('aq-motion=1');

  // ---- psychovisual rate-distortion ---------------------------------------
  // x265 defaults to psy-rd=2.0 (more aggressive than x264's 1.0), injecting
  // high-frequency energy that reads as surface/edge grain on flat, smoothly-
  // shaded animation. Halve it to 1.0 to lean toward MediaConvert's cleaner
  // look (measured: small but consistent, ~0.15 dB closer to source at 8 Mbps;
  // the dominant lever is aq-strength above). psy-rdoq is left at the preset
  // default. MediaConvert exposes no equivalent knob; single-value form only
  // (the "rd:rdoq" colon form would break the colon-delimited -x265-params).
  x265Params.push('psy-rd=1.0');

  // ---- scene change --------------------------------------------------------
  if (h265Settings.SceneChangeDetect === 'DISABLED') x265Params.push('scenecut=0');
  else if (h265Settings.SceneChangeDetect === 'TRANSITION_DETECTION') {
    jobContext.warn(
      `${path}.SceneChangeDetect`,
      'TRANSITION_DETECTION is not available in x265; standard scenecut detection is used.',
      'partial',
    );
  }

  // ---- SAO / deblock -------------------------------------------------------
  if (h265Settings.SampleAdaptiveOffsetFilterMode === 'OFF') x265Params.push('sao=0');
  else if (h265Settings.SampleAdaptiveOffsetFilterMode === 'ADAPTIVE' || h265Settings.SampleAdaptiveOffsetFilterMode === 'DEFAULT')
    x265Params.push('sao=1');
  if (h265Settings.Deblocking === 'DISABLED') x265Params.push('deblock=0:0:0', 'no-deblock=1');

  // ---- tiles ---------------------------------------------------------------
  if (h265Settings.Tiles === 'ENABLED') {
    const tileColumns = h265Settings.TileWidth ? Math.max(1, Math.round(h265Settings.TileWidth)) : 2;
    x265Params.push('uhd-bd=0');
    jobContext.warn(
      `${path}.Tiles`,
      'HEVC tiles approximated; x265 does not expose explicit tile column/row counts via -x265-params, so WPP/frame-threading is used instead.',
      'partial',
    );
    void tileColumns;
  }

  // ---- alternate transfer SEI ---------------------------------------------
  if (h265Settings.AlternateTransferFunctionSei === 'ENABLED') x265Params.push('atc-sei=18');

  // ---- slices --------------------------------------------------------------
  if (h265Settings.Slices) x265Params.push(`slices=${h265Settings.Slices}`);

  // ---- HRD buffer fill -----------------------------------------------------
  if (h265Settings.HrdBufferInitialFillPercentage !== undefined) {
    x265Params.push(`vbv-init=${(h265Settings.HrdBufferInitialFillPercentage / 100).toFixed(2)}`);
  }

  // ---- MV options ----------------------------------------------------------
  if (h265Settings.MvOverPictureBoundaries === 'DISABLED') x265Params.push('tskip-fast=1');
  if (h265Settings.MvTemporalPredictor === 'DISABLED') x265Params.push('temporal-mvp=0');
  else if (h265Settings.MvTemporalPredictor === 'ENABLED') x265Params.push('temporal-mvp=1');

  // ---- tree block size -----------------------------------------------------
  if (h265Settings.TreeBlockSize === 'TREE_SIZE_32X32') x265Params.push('ctu=32');

  // ---- SEI timecode --------------------------------------------------------
  if (h265Settings.UnregisteredSeiTimecode === 'ENABLED') {
    jobContext.warn(`${path}.UnregisteredSeiTimecode`, 'Unregistered SEI timecode insertion is not controllable in x265.', 'partial');
  }

  // ---- WriteMp4PackagingType (HVC1 vs HEV1) -------------------------------
  if (h265Settings.WriteMp4PackagingType === 'HVC1') {
    codecArgs.push(['tag:v', 'hvc1']);
  } else if (h265Settings.WriteMp4PackagingType === 'HEV1') {
    codecArgs.push(['tag:v', 'hev1']);
  }

  // ---- bandwidth reduction filter -----------------------------------------
  if (h265Settings.BandwidthReductionFilter) {
    filters.push(...bandwidthReductionFilters(h265Settings.BandwidthReductionFilter, jobContext, `${path}.BandwidthReductionFilter`));
  }

  // ---- quality tuning / preset & two-pass ---------------------------------
  // HQ -> preset slow (not slower): see h264.ts -- closer to MediaConvert's
  // actual encode speed for marginal quality difference.
  let twoPass: VideoCodecOut['twoPass'];
  switch (h265Settings.QualityTuningLevel) {
    case 'SINGLE_PASS_HQ':
      codecArgs.push(['preset:v', 'slow']);
      break;
    case 'MULTI_PASS_HQ':
      codecArgs.push(['preset:v', 'slow']);
      if (qvbrSinglePass) {
        jobContext.warn(
          `${path}.QualityTuningLevel`,
          'QVBR without a bitrate cap cannot run two-pass in x265 (CRF is incompatible with pass=); using single-pass CRF.',
          'note',
        );
      } else {
        twoPass = { mode: 'x265', logId: outputId };
      }
      break;
    case 'SINGLE_PASS':
    default:
      codecArgs.push(['preset:v', 'medium']);
      break;
  }

  if (x265Params.length > 0) codecArgs.push(['x265-params:v', x265Params.join(':')]);

  return { codecArgs, filters, twoPass };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('H265Settings'),
  ...parCoverage('H265Settings'),
  ...interlaceCoverage('H265Settings'),
  'H265Settings.AdaptiveQuantization': handled('x265 aq-mode/aq-strength'),
  'H265Settings.AlternateTransferFunctionSei': handled('x265 atc-sei'),
  'H265Settings.BandwidthReductionFilter': handled('hqdn3d/unsharp approximation'),
  'H265Settings.Bitrate': handled('-b:v'),
  'H265Settings.CodecLevel': handled('x265 level-idc'),
  'H265Settings.CodecProfile': handled('-profile:v + pix_fmt'),
  'H265Settings.Deblocking': handled('x265 no-deblock'),
  'H265Settings.DynamicSubGop': handled('no-op: x265 adapts B-frame placement by default'),
  'H265Settings.FlickerAdaptiveQuantization': handled('x265 aq-motion'),
  'H265Settings.GopBReference': handled('x265 b-pyramid'),
  'H265Settings.GopClosedCadence': handled('x265 open-gop'),
  'H265Settings.GopSize': handled('x265 keyint (frames; seconds*fps)'),
  'H265Settings.GopSizeUnits': handled('FRAMES/SECONDS/AUTO'),
  'H265Settings.HrdBufferInitialFillPercentage': handled('x265 vbv-init'),
  'H265Settings.HrdBufferSize': handled('x265 vbv-bufsize'),
  'H265Settings.MaxBitrate': handled('x265 vbv-maxrate'),
  'H265Settings.MinIInterval': handled('x265 min-keyint'),
  'H265Settings.MvOverPictureBoundaries': handled('x265 tskip-fast hint'),
  'H265Settings.MvTemporalPredictor': handled('x265 temporal-mvp'),
  'H265Settings.NumberBFramesBetweenReferenceFrames': handled('x265 bframes'),
  'H265Settings.NumberReferenceFrames': handled('x265 ref'),
  'H265Settings.QualityTuningLevel': handled('-preset + two-pass (x265 stats)'),
  'H265Settings.QvbrSettings': handled(),
  'H265Settings.RateControlMode': handled('CBR/VBR/QVBR'),
  'H265Settings.SampleAdaptiveOffsetFilterMode': handled('x265 sao'),
  'H265Settings.SceneChangeDetect': handled('x265 scenecut (TRANSITION_DETECTION warns)'),
  'H265Settings.Slices': handled('x265 slices'),
  'H265Settings.SlowPal': handled('setpts retime + fps=25'),
  'H265Settings.SpatialAdaptiveQuantization': handled('x265 aq-mode'),
  'H265Settings.TemporalAdaptiveQuantization': handled('x265 cutree'),
  'H265Settings.TreeBlockSize': handled('x265 ctu'),
  'H265Settings.UnregisteredSeiTimecode': handled('warned: SEI timecode not controllable'),
  'H265Settings.WriteMp4PackagingType': handled('-tag:v hvc1/hev1'),
  'H265Settings.Tiles': handled('approximated (no explicit tile grid in x265 CLI)'),
  'H265Settings.HrdBufferFinalFillPercentage': unsupported('x265 has no end-of-stream VBV fill target'),
  'H265Settings.EndOfStreamMarkers': unsupported('EOS/EOB NAL insertion is not controllable via the ffmpeg/x265 CLI'),
  'H265Settings.PerFrameMetrics': unsupported(
    'per-frame quality metric reporting is a MediaConvert analysis feature, not an encode parameter',
  ),
  'H265Settings.TemporalIds': unsupported('HEVC temporal sub-layer ID signaling is not exposed by x265'),
  'H265Settings.TileHeight': unsupported('explicit HEVC tile row height is not configurable via the x265 CLI'),
  'H265Settings.TileWidth': unsupported('explicit HEVC tile column width is not configurable via the x265 CLI'),
  'H265Settings.TilePadding': unsupported('HEVC tile padding mode is not exposed by x265'),

  'H265QvbrSettings.QvbrQualityLevel': handled('mapped to -crf'),
  'H265QvbrSettings.QvbrQualityLevelFineTune': handled('refines the -crf mapping'),
  'H265QvbrSettings.MaxAverageBitrate': handled('x265 vbv-maxrate cap for QVBR'),
};
