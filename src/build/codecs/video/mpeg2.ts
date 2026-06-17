/**
 * MPEG2 -> mpeg2video.
 */
import type { Mpeg2Settings, VideoDescription } from '@aws-sdk/client-mediaconvert';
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

// mpeg2video's -intra_dc_precision is an OFFSET added to 8 bits (valid range
// 0-3), NOT the absolute bit count: 0=8-bit, 1=9-bit, 2=10-bit, 3=11-bit.
// Passing 9/10/11 errors with "Result too large".
const DC_PRECISION: Record<string, string> = {
  INTRA_DC_PRECISION_8: '0',
  INTRA_DC_PRECISION_9: '1',
  INTRA_DC_PRECISION_10: '2',
  INTRA_DC_PRECISION_11: '3',
};

export function buildMpeg2(
  mpeg2Settings: Mpeg2Settings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'mpeg2video']];
  const filters: string[] = [];

  // H1: ffmpeg applies only the LAST -flags:v occurrence, so every flag value
  // (interlace +ildct+ilme, closed GOP +cgop, D-10 +ildct) must be merged into
  // a single -flags:v arg. Collect the individual flag tokens here and push one
  // combined arg at the end.
  const videoFlags = new Set<string>();
  const collectFlags = (args: KeyValueArg[]): KeyValueArg[] =>
    args.filter(([key, value]) => {
      if (key === 'flags:v' && value !== null) {
        for (const token of value.split('+')) if (token) videoFlags.add(token);
        return false;
      }
      return true;
    });

  const framerateResult = framerateArgs(mpeg2Settings, jobContext, path);
  filters.push(...framerateResult.filters);
  filters.push(...parArgs(mpeg2Settings));
  const interlaceResult = interlaceArgs(mpeg2Settings, jobContext, path);
  filters.push(...interlaceResult.filters);
  codecArgs.push(...collectFlags(interlaceResult.codecArgs));
  filters.push(...slowPalFilters(mpeg2Settings.SlowPal, jobContext, path));

  // ---- profile / pix_fmt ---------------------------------------------------
  if (mpeg2Settings.CodecProfile === 'PROFILE_422') {
    codecArgs.push(['pix_fmt:v', 'yuv422p']);
  } else if (mpeg2Settings.CodecProfile === 'MAIN') {
    codecArgs.push(['pix_fmt:v', 'yuv420p']);
  }
  // CodecLevel: mpeg2video derives the level from resolution/bitrate; ffmpeg has
  // no robust per-name level option for this encoder, so it is informational.
  if (mpeg2Settings.CodecLevel && mpeg2Settings.CodecLevel !== 'AUTO') {
    jobContext.warn(
      `${path}.CodecLevel`,
      'mpeg2video infers the MPEG-2 level from resolution and bitrate; an explicit level name is not applied.',
      'note',
    );
  }

  // ---- rate control --------------------------------------------------------
  // Real MediaConvert jobs with RateControlMode unset + Bitrate produce exact
  // constant-bitrate output (verified: 50 Mbps XDCAM MXF padded to 50 Mbps),
  // and bare -b:v makes mpeg2video undershoot badly. Default to CBR.
  const rateControlMode = mpeg2Settings.RateControlMode ?? 'CBR';
  if (rateControlMode === 'CBR') {
    const bitrate = String(mpeg2Settings.Bitrate ?? 15_000_000);
    codecArgs.push(
      ['b:v', bitrate],
      ['minrate:v', bitrate],
      ['maxrate:v', bitrate],
      ['bufsize:v', String(mpeg2Settings.HrdBufferSize ?? Number(bitrate))],
    );
  } else {
    // VBR. mpeg2video rejects a buffer size without a matching max rate
    // ("Either both buffer size and max rate or neither must be specified"),
    // and the rc buffer is what lets it track the average (bare -b:v undershoots
    // badly). So emit bufsize only together with a maxrate; default the ceiling
    // to MaxBitrate, else the average Bitrate.
    const maxRate = mpeg2Settings.MaxBitrate ?? mpeg2Settings.Bitrate;
    if (mpeg2Settings.Bitrate) codecArgs.push(['b:v', String(mpeg2Settings.Bitrate)]);
    if (maxRate) {
      codecArgs.push(['maxrate:v', String(maxRate)]);
      codecArgs.push(['bufsize:v', String(mpeg2Settings.HrdBufferSize ?? maxRate)]);
    }
  }
  if (mpeg2Settings.HrdBufferInitialFillPercentage !== undefined) {
    codecArgs.push([
      'rc_init_occupancy:v',
      String(
        Math.round(((mpeg2Settings.HrdBufferSize ?? mpeg2Settings.Bitrate ?? 0) * mpeg2Settings.HrdBufferInitialFillPercentage) / 100),
      ),
    ]);
  }

  // ---- GOP -----------------------------------------------------------------
  const keyint = gopKeyint(mpeg2Settings.GopSize, mpeg2Settings.GopSizeUnits, framerateResult, jobContext, path);
  if (keyint !== null) codecArgs.push(['g:v', String(keyint)]);
  if (mpeg2Settings.MinIInterval) {
    jobContext.warn(`${path}.MinIInterval`, 'mpeg2video does not expose a minimum I-frame interval; setting ignored.', 'note');
  }
  if (mpeg2Settings.GopClosedCadence === 0) videoFlags.add('cgop');

  // ---- B-frames ------------------------------------------------------------
  // console default is 2 B-frames; ffmpeg mpeg2video defaults to 0
  codecArgs.push(['bf:v', String(mpeg2Settings.NumberBFramesBetweenReferenceFrames ?? 2)]);

  // ---- intra DC precision --------------------------------------------------
  if (mpeg2Settings.IntraDcPrecision && mpeg2Settings.IntraDcPrecision !== 'AUTO') {
    const dcPrecision = DC_PRECISION[mpeg2Settings.IntraDcPrecision];
    if (dcPrecision) codecArgs.push(['intra_dc_precision:v', dcPrecision]);
  }

  // ---- adaptive quantization ----------------------------------------------
  if (mpeg2Settings.AdaptiveQuantization === 'OFF') {
    // default
  } else if (
    mpeg2Settings.AdaptiveQuantization === 'LOW' ||
    mpeg2Settings.AdaptiveQuantization === 'MEDIUM' ||
    mpeg2Settings.AdaptiveQuantization === 'HIGH'
  ) {
    codecArgs.push(['mpv_flags:v', '+naq']);
  }
  if (mpeg2Settings.SpatialAdaptiveQuantization === 'ENABLED' && !codecArgs.some(([key]) => key === 'mpv_flags:v')) {
    codecArgs.push(['mpv_flags:v', '+naq']);
  }
  if (mpeg2Settings.TemporalAdaptiveQuantization === 'ENABLED') {
    jobContext.warn(`${path}.TemporalAdaptiveQuantization`, 'mpeg2video has no temporal adaptive quantization control; ignored.', 'note');
  }

  // ---- scene change --------------------------------------------------------
  if (mpeg2Settings.SceneChangeDetect === 'DISABLED') codecArgs.push(['sc_threshold:v', '1000000000']);

  // ---- syntax (D-10 / IMX) -------------------------------------------------
  if (mpeg2Settings.Syntax === 'D_10') {
    videoFlags.add('ildct');
    codecArgs.push(['intra_vlc:v', '1'], ['non_linear_quant:v', '1']);
    jobContext.warn(
      `${path}.Syntax`,
      'D-10 (IMX) syntax approximated with 4:2:2 + intra-VLC + nonlinear quant; full SMPTE 356M conformance is not guaranteed.',
      'partial',
    );
  }

  // ---- softness ------------------------------------------------------------
  if (mpeg2Settings.Softness !== undefined && mpeg2Settings.Softness !== 0) {
    jobContext.warn(`${path}.Softness`, 'Quantization softness has no mpeg2video equivalent; ignored.', 'note');
  }

  // ---- quality tuning / two-pass ------------------------------------------
  let twoPass: VideoCodecOut['twoPass'];
  if (mpeg2Settings.QualityTuningLevel === 'MULTI_PASS') {
    twoPass = { mode: 'generic', logId: outputId };
  }

  // H1: emit all collected video flags as a single combined -flags:v arg
  // (order: ildct, ilme, cgop) so none is silently dropped by ffmpeg.
  if (videoFlags.size > 0) {
    const ordered = ['ildct', 'ilme', 'cgop'].filter((flag) => videoFlags.has(flag));
    for (const flag of videoFlags) if (!ordered.includes(flag)) ordered.push(flag);
    codecArgs.push(['flags:v', `+${ordered.join('+')}`]);
  }

  return { codecArgs, filters, twoPass };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('Mpeg2Settings'),
  ...parCoverage('Mpeg2Settings'),
  ...interlaceCoverage('Mpeg2Settings'),
  'Mpeg2Settings.AdaptiveQuantization': handled('mpv_flags +naq'),
  'Mpeg2Settings.Bitrate': handled('-b:v'),
  'Mpeg2Settings.CodecLevel': handled('informational: level inferred from resolution/bitrate'),
  'Mpeg2Settings.CodecProfile': handled('pix_fmt 4:2:2 vs 4:2:0'),
  'Mpeg2Settings.DynamicSubGop': handled('no-op: encoder picks B-frame placement'),
  'Mpeg2Settings.GopClosedCadence': handled('+cgop flag'),
  'Mpeg2Settings.GopSize': handled('-g (frames / seconds*fps)'),
  'Mpeg2Settings.GopSizeUnits': handled('FRAMES/SECONDS'),
  'Mpeg2Settings.HrdBufferInitialFillPercentage': handled('-rc_init_occupancy'),
  'Mpeg2Settings.HrdBufferSize': handled('-bufsize:v'),
  'Mpeg2Settings.IntraDcPrecision': handled('-intra_dc_precision'),
  'Mpeg2Settings.MaxBitrate': handled('-maxrate:v'),
  'Mpeg2Settings.MinIInterval': handled('warned: no min I-interval control'),
  'Mpeg2Settings.NumberBFramesBetweenReferenceFrames': handled('-bf:v'),
  'Mpeg2Settings.QualityTuningLevel': handled('two-pass when MULTI_PASS'),
  'Mpeg2Settings.RateControlMode': handled('CBR (minrate=maxrate) / VBR'),
  'Mpeg2Settings.SceneChangeDetect': handled('-sc_threshold'),
  'Mpeg2Settings.SlowPal': handled('setpts retime + fps=25'),
  'Mpeg2Settings.Softness': handled('warned: no equivalent'),
  'Mpeg2Settings.SpatialAdaptiveQuantization': handled('mpv_flags +naq'),
  'Mpeg2Settings.Syntax': handled('D-10/IMX approximation (warns)'),
  'Mpeg2Settings.TemporalAdaptiveQuantization': handled('warned: no equivalent'),
  'Mpeg2Settings.PerFrameMetrics': unsupported(
    'per-frame quality metric reporting is a MediaConvert analysis feature, not an encode parameter',
  ),
  'Mpeg2Settings.HrdBufferFinalFillPercentage': unsupported(
    'mpeg2video has no end-of-stream VBV fill target; only initial occupancy is exposed',
  ),
};
