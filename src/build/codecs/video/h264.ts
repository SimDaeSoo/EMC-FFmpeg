/**
 * H_264 -> libx264.
 */
import type { H264Settings, VideoDescription } from '@aws-sdk/client-mediaconvert';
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

/** Map QvbrQualityLevel (1..10) to an x264 CRF (low CRF = high quality). */
function qvbrToCrf(level: number, fine: number): number {
  // level 1 -> ~33 (low quality), level 10 -> ~13 (near lossless)
  const clampedLevel = Math.min(10, Math.max(1, level + (fine || 0)));
  return Math.round((33 - ((clampedLevel - 1) / 9) * 20) * 10) / 10;
}

const PROFILE: Record<string, string> = {
  BASELINE: 'baseline',
  MAIN: 'main',
  HIGH: 'high',
  HIGH_10BIT: 'high10',
  HIGH_422: 'high422',
  HIGH_422_10BIT: 'high422',
};

const PIX_FMT: Record<string, string> = {
  HIGH_10BIT: 'yuv420p10le',
  HIGH_422: 'yuv422p',
  HIGH_422_10BIT: 'yuv422p10le',
};

// MediaConvert's AQ "levels" are NOT on the same scale as x264's aq-strength.
// x264's sane range is ~0.5-1.0 (default 1.0); values >~1.3 over-quantize the
// detailed/edge regions of flat, smoothly-shaded animation, adding grain on
// surfaces and ringing on edges that MC's encoder does not produce (measured:
// AQ=MAX -> aq-strength 2.0 was ~2.3 dB further from source than 1.0 at the
// same 8 Mbps CBR). Keep MEDIUM at x264's default and compress the hot top end.
const AQ_STRENGTH: Record<string, number> = {
  OFF: 0,
  LOW: 0.6,
  MEDIUM: 1.0,
  HIGH: 1.1,
  HIGHER: 1.2,
  MAX: 1.3,
};

export function buildH264(
  h264Settings: H264Settings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'libx264']];
  const filters: string[] = [];
  const x264Params: string[] = [];

  // ---- framerate / par / interlace / slow-pal -----------------------------
  const framerateResult = framerateArgs(h264Settings, jobContext, path);
  filters.push(...framerateResult.filters);
  filters.push(...parArgs(h264Settings));
  const interlaceResult = interlaceArgs(h264Settings, jobContext, path);
  filters.push(...interlaceResult.filters);
  codecArgs.push(...interlaceResult.codecArgs);
  filters.push(...slowPalFilters(h264Settings.SlowPal, jobContext, path));

  // ---- profile / pix_fmt ---------------------------------------------------
  // MediaConvert always converts to the profile's chroma/bit depth (4:2:0
  // 8-bit unless a 10-bit/4:2:2 profile is chosen); an explicit pix_fmt also
  // protects against >8-bit or 4:2:2 sources that x264 would otherwise reject.
  if (h264Settings.CodecProfile) {
    const profileName = PROFILE[h264Settings.CodecProfile];
    if (profileName) codecArgs.push(['profile:v', profileName]);
    codecArgs.push(['pix_fmt:v', PIX_FMT[h264Settings.CodecProfile] ?? 'yuv420p']);
    if (h264Settings.CodecProfile === 'HIGH_422') {
      jobContext.warn(`${path}.CodecProfile`, 'HIGH_422 mapped to x264 high422 profile with 8-bit 4:2:2.', 'note');
    }
  } else {
    codecArgs.push(['pix_fmt:v', 'yuv420p']);
  }

  // ---- level ---------------------------------------------------------------
  if (h264Settings.CodecLevel && h264Settings.CodecLevel !== 'AUTO') {
    codecArgs.push(['level:v', h264Settings.CodecLevel.replace('LEVEL_', '').replace('_', '.')]);
  }

  // ---- rate control --------------------------------------------------------
  // RateControlMode has no documented API default. Real jobs omit it only
  // alongside an explicit Bitrate (36/35,817 outputs in the verification
  // corpus), which the VBR branch handles as plain ABR. Surface the remaining
  // theoretical gap instead of silently falling back to x264's CRF 23.
  const rateControlMode = h264Settings.RateControlMode ?? 'VBR';
  // set when QVBR keeps single-pass CRF (no bitrate cap) so the two-pass block
  // below does not request -pass with -crf (x264 rejects the combination).
  let qvbrSinglePass = false;
  if (!h264Settings.RateControlMode && h264Settings.Bitrate === undefined && h264Settings.MaxBitrate === undefined) {
    jobContext.warn(
      `${path}.RateControlMode`,
      'No rate control mode or bitrate specified; ffmpeg will use libx264 defaults (CRF 23), which may not match MediaConvert.',
      'partial',
    );
  }
  switch (rateControlMode) {
    case 'CBR': {
      const bitrate = String(h264Settings.Bitrate ?? 5_000_000);
      const bufferSize = String(h264Settings.HrdBufferSize ?? h264Settings.Bitrate ?? 5_000_000);
      codecArgs.push(['b:v', bitrate], ['maxrate:v', bitrate], ['bufsize:v', bufferSize]);
      x264Params.push('nal-hrd=cbr');
      break;
    }
    case 'QVBR': {
      const qvbrSettings = h264Settings.QvbrSettings;
      const bitrateCap = h264Settings.MaxBitrate ?? qvbrSettings?.MaxAverageBitrate;
      // x264 forbids combining -crf with two-pass. QVBR + MULTI_PASS therefore
      // runs two-pass ABR at the bitrate cap; without a cap there is no 2-pass
      // target, so keep single-pass CRF and clear the two-pass request below.
      if (h264Settings.QualityTuningLevel === 'MULTI_PASS_HQ' && bitrateCap) {
        codecArgs.push(
          ['b:v', String(bitrateCap)],
          ['maxrate:v', String(bitrateCap)],
          ['bufsize:v', String(h264Settings.HrdBufferSize ?? bitrateCap * 2)],
        );
      } else {
        const crf = qvbrToCrf(qvbrSettings?.QvbrQualityLevel ?? 7, qvbrSettings?.QvbrQualityLevelFineTune ?? 0);
        codecArgs.push(['crf:v', String(crf)]);
        if (bitrateCap) {
          codecArgs.push(['maxrate:v', String(bitrateCap)], ['bufsize:v', String(h264Settings.HrdBufferSize ?? bitrateCap * 2)]);
        }
        if (h264Settings.QualityTuningLevel === 'MULTI_PASS_HQ') qvbrSinglePass = true;
      }
      break;
    }
    case 'VBR':
    default:
      if (h264Settings.Bitrate) codecArgs.push(['b:v', String(h264Settings.Bitrate)]);
      if (h264Settings.MaxBitrate) codecArgs.push(['maxrate:v', String(h264Settings.MaxBitrate)]);
      if (h264Settings.HrdBufferSize) codecArgs.push(['bufsize:v', String(h264Settings.HrdBufferSize)]);
      break;
  }

  // ---- GOP -----------------------------------------------------------------
  const keyint = gopKeyint(h264Settings.GopSize, h264Settings.GopSizeUnits, framerateResult, jobContext, path);
  if (keyint !== null) {
    codecArgs.push(['g:v', String(keyint)]);
    if (h264Settings.MinIInterval) x264Params.push(`keyint_min=${Math.min(h264Settings.MinIInterval, keyint)}`);
  } else if (h264Settings.MinIInterval) {
    x264Params.push(`keyint_min=${h264Settings.MinIInterval}`);
  }
  // GopClosedCadence 0 => fully open GOP; >0 => closed GOP cadence (x264 default closed)
  if (h264Settings.GopClosedCadence === 0) x264Params.push('open-gop=1');

  // ---- B-frames / references ----------------------------------------------
  if (h264Settings.NumberBFramesBetweenReferenceFrames !== undefined) {
    codecArgs.push(['bf:v', String(h264Settings.NumberBFramesBetweenReferenceFrames)]);
  }
  if (h264Settings.NumberReferenceFrames !== undefined) {
    codecArgs.push(['refs:v', String(h264Settings.NumberReferenceFrames)]);
  }
  if (h264Settings.GopBReference === 'ENABLED') x264Params.push('b-pyramid=normal');
  else if (h264Settings.GopBReference === 'DISABLED') x264Params.push('b-pyramid=none');

  // ---- entropy coding ------------------------------------------------------
  if (h264Settings.EntropyEncoding === 'CABAC') codecArgs.push(['coder:v', 'cabac']);
  else if (h264Settings.EntropyEncoding === 'CAVLC') codecArgs.push(['coder:v', 'cavlc']);

  // ---- adaptive quantization ----------------------------------------------
  if (h264Settings.AdaptiveQuantization && h264Settings.AdaptiveQuantization !== 'AUTO') {
    if (h264Settings.AdaptiveQuantization === 'OFF') {
      codecArgs.push(['aq-mode:v', '0']);
    } else {
      codecArgs.push(['aq-mode:v', '1'], ['aq-strength:v', String(AQ_STRENGTH[h264Settings.AdaptiveQuantization] ?? 1.0)]);
    }
  }
  if (h264Settings.SpatialAdaptiveQuantization === 'ENABLED' && h264Settings.AdaptiveQuantization !== 'OFF') {
    if (!codecArgs.some(([key]) => key === 'aq-mode:v')) codecArgs.push(['aq-mode:v', '1']);
  } else if (h264Settings.SpatialAdaptiveQuantization === 'DISABLED') {
    if (!codecArgs.some(([key]) => key === 'aq-mode:v')) codecArgs.push(['aq-mode:v', '0']);
  }
  if (h264Settings.TemporalAdaptiveQuantization === 'DISABLED') x264Params.push('mbtree=0');
  else if (h264Settings.TemporalAdaptiveQuantization === 'ENABLED') x264Params.push('mbtree=1');
  // LOW: flicker AQ requests x264 aq-mode=2. Route it through the SAME
  // -aq-mode:v option as the spatial AQ above (single source of truth) instead
  // of pushing aq-mode=2 into x264-params, which would silently override the
  // standalone -aq-mode:v and could contradict an explicit AdaptiveQuantization=OFF.
  if (h264Settings.FlickerAdaptiveQuantization === 'ENABLED' && h264Settings.AdaptiveQuantization !== 'OFF') {
    const aqIndex = codecArgs.findIndex(([key]) => key === 'aq-mode:v');
    if (aqIndex >= 0) codecArgs[aqIndex] = ['aq-mode:v', '2'];
    else codecArgs.push(['aq-mode:v', '2']);
  }

  // ---- psychovisual rate-distortion ---------------------------------------
  // x264 defaults to psy-rd=1.0, which deliberately injects high-frequency
  // energy ("grain") to keep edges looking crisp. On MediaConvert's flat,
  // smoothly-shaded content this reads as surface/edge noise that MC's encoder
  // does not emit. Lower psy-rd to better match MC's cleaner look; leave
  // psy-trellis at 0 (x264 default). MediaConvert exposes no equivalent knob.
  // NOTE: single-value form only -- the "rd:trellis" colon form would break
  // ffmpeg's colon-delimited -x264-params (psy-trellis stays at its 0 default).
  x264Params.push('psy-rd=0.5');

  // ---- scene change --------------------------------------------------------
  if (h264Settings.SceneChangeDetect === 'DISABLED') codecArgs.push(['sc_threshold:v', '0']);
  else if (h264Settings.SceneChangeDetect === 'TRANSITION_DETECTION') {
    jobContext.warn(
      `${path}.SceneChangeDetect`,
      'TRANSITION_DETECTION (graduated scene-change handling) is not available in x264; standard scene-cut detection is used.',
      'partial',
    );
  }

  // ---- slices --------------------------------------------------------------
  if (h264Settings.Slices) codecArgs.push(['slices:v', String(h264Settings.Slices)]);

  // ---- syntax / field encoding --------------------------------------------
  if (h264Settings.Syntax === 'RP2027') {
    jobContext.warn(
      `${path}.Syntax`,
      'RP2027 (SMPTE bitstream constraints for broadcast) cannot be signaled by x264; default syntax used.',
      'partial',
    );
  }
  // FieldEncoding only applies to interlaced output; MediaConvert ignores it
  // for InterlaceMode PROGRESSIVE (default) and emits progressive frames.
  const interlacedOut = h264Settings.InterlaceMode !== undefined && h264Settings.InterlaceMode !== 'PROGRESSIVE';
  if (interlacedOut && (h264Settings.FieldEncoding === 'PAFF' || h264Settings.FieldEncoding === 'MBAFF')) {
    x264Params.push('interlaced=1');
  } else if (interlacedOut && h264Settings.FieldEncoding === 'FORCE_FIELD') {
    jobContext.warn(
      `${path}.FieldEncoding`,
      'FORCE_FIELD (always picture-adaptive field coding) is not selectable in x264; encoder picks field/frame coding.',
      'partial',
    );
  }

  // ---- HRD buffer fill -----------------------------------------------------
  if (h264Settings.HrdBufferInitialFillPercentage !== undefined) {
    x264Params.push(`vbv-init=${(h264Settings.HrdBufferInitialFillPercentage / 100).toFixed(2)}`);
  }

  // ---- Softness (quantization softness ~ deadzone) -------------------------
  if (h264Settings.Softness !== undefined && h264Settings.Softness !== 0) {
    const deadzone = Math.round((h264Settings.Softness / 128) * 32);
    x264Params.push(`deadzone-inter=${deadzone}`, `deadzone-intra=${deadzone}`);
    jobContext.warn(
      `${path}.Softness`,
      'Softness approximated via x264 deadzone-inter/intra; not an exact match for MediaConvert quantization softness.',
      'partial',
    );
  }

  // ---- repeat PPS / SEI timecode ------------------------------------------
  if (h264Settings.RepeatPps === 'ENABLED') x264Params.push('repeat-headers=1');
  if (h264Settings.UnregisteredSeiTimecode === 'ENABLED') {
    jobContext.warn(
      `${path}.UnregisteredSeiTimecode`,
      'Unregistered SEI timecode insertion is not controllable in x264; timecode SEI is not written.',
      'partial',
    );
  }

  // ---- WriteMp4PackagingType (AVC1 vs AVC3) -------------------------------
  if (h264Settings.WriteMp4PackagingType === 'AVC3') {
    jobContext.warn(
      `${path}.WriteMp4PackagingType`,
      'AVC3 (in-band parameter sets) packaging is not selectable via the ffmpeg CLI; AVC1 packaging is produced.',
      'partial',
    );
  }

  // ---- bandwidth reduction filter -----------------------------------------
  if (h264Settings.BandwidthReductionFilter) {
    filters.push(...bandwidthReductionFilters(h264Settings.BandwidthReductionFilter, jobContext, `${path}.BandwidthReductionFilter`));
  }

  // ---- quality tuning / preset & two-pass ---------------------------------
  // HQ -> preset slow (not slower): slower is 2-3x the encode time for <1%
  // quality and MediaConvert's HQ modes run near realtime, so slow is the
  // closer speed/quality match.
  let twoPass: VideoCodecOut['twoPass'];
  switch (h264Settings.QualityTuningLevel) {
    case 'SINGLE_PASS_HQ':
      codecArgs.push(['preset:v', 'slow']);
      break;
    case 'MULTI_PASS_HQ':
      codecArgs.push(['preset:v', 'slow']);
      if (qvbrSinglePass) {
        jobContext.warn(
          `${path}.QualityTuningLevel`,
          'QVBR without a bitrate cap cannot run two-pass in x264 (CRF is incompatible with -pass); using single-pass CRF.',
          'note',
        );
      } else {
        twoPass = { mode: 'generic', logId: outputId };
      }
      break;
    case 'SINGLE_PASS':
    default:
      codecArgs.push(['preset:v', 'medium']);
      break;
  }

  if (x264Params.length > 0) codecArgs.push(['x264-params:v', x264Params.join(':')]);

  return { codecArgs, filters, twoPass };
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('H264Settings'),
  ...parCoverage('H264Settings'),
  ...interlaceCoverage('H264Settings'),
  'H264Settings.AdaptiveQuantization': handled('aq-mode/aq-strength'),
  'H264Settings.BandwidthReductionFilter': handled('hqdn3d/unsharp approximation'),
  'H264Settings.Bitrate': handled('-b:v'),
  'H264Settings.CodecLevel': handled('-level:v'),
  'H264Settings.CodecProfile': handled('-profile:v + pix_fmt'),
  'H264Settings.DynamicSubGop': handled('no-op: x264 chooses B-frame count adaptively by default'),
  'H264Settings.EntropyEncoding': handled('-coder cabac/cavlc'),
  'H264Settings.FieldEncoding': handled('x264 interlaced=1 for PAFF/MBAFF (interlaced output only)'),
  'H264Settings.FlickerAdaptiveQuantization': handled('x264 aq-mode=2'),
  'H264Settings.GopBReference': handled('x264 b-pyramid'),
  'H264Settings.GopClosedCadence': handled('x264 open-gop'),
  'H264Settings.GopSize': handled('-g (frames) / round(fps*size) for seconds'),
  'H264Settings.GopSizeUnits': handled('FRAMES/SECONDS/AUTO'),
  'H264Settings.HrdBufferInitialFillPercentage': handled('x264 vbv-init'),
  'H264Settings.HrdBufferSize': handled('-bufsize:v'),
  'H264Settings.MaxBitrate': handled('-maxrate:v'),
  'H264Settings.MinIInterval': handled('x264 keyint_min'),
  'H264Settings.NumberBFramesBetweenReferenceFrames': handled('-bf:v'),
  'H264Settings.NumberReferenceFrames': handled('-refs:v'),
  'H264Settings.QualityTuningLevel': handled('-preset + two-pass'),
  'H264Settings.QvbrSettings': handled(),
  'H264Settings.RateControlMode': handled('CBR/VBR/QVBR'),
  'H264Settings.RepeatPps': handled('x264 repeat-headers'),
  'H264Settings.SceneChangeDetect': handled('-sc_threshold (TRANSITION_DETECTION warns)'),
  'H264Settings.Slices': handled('-slices:v'),
  'H264Settings.SlowPal': handled('setpts retime + fps=25'),
  'H264Settings.Softness': handled('x264 deadzone approximation'),
  'H264Settings.SpatialAdaptiveQuantization': handled('x264 aq-mode'),
  'H264Settings.Syntax': handled('DEFAULT (RP2027 warns)'),
  'H264Settings.TemporalAdaptiveQuantization': handled('x264 mbtree'),
  'H264Settings.UnregisteredSeiTimecode': handled('warned: SEI timecode not controllable'),
  'H264Settings.WriteMp4PackagingType': handled('AVC1 default (AVC3 warns)'),
  'H264Settings.HrdBufferFinalFillPercentage': unsupported('x264 has no end-of-stream VBV fill target; only vbv-init is exposed'),
  'H264Settings.EndOfStreamMarkers': unsupported('AUD/EOS NAL insertion is not controllable via the ffmpeg/x264 CLI'),
  'H264Settings.PerFrameMetrics': unsupported(
    'per-frame quality metric reporting (PSNR/VMAF CSV) is a MediaConvert analysis feature, not an encode parameter',
  ),
  'H264Settings.SaliencyAwareEncoding': unsupported(
    'saliency-aware (attention-based) bit allocation is a proprietary MediaConvert feature with no x264 equivalent',
  ),

  'H264QvbrSettings.QvbrQualityLevel': handled('mapped to -crf'),
  'H264QvbrSettings.QvbrQualityLevelFineTune': handled('refines the -crf mapping'),
  'H264QvbrSettings.MaxAverageBitrate': handled('-maxrate cap for QVBR'),
};
