/**
 * XAVC -> libx264 approximation (Sony XAVC is constrained H.264/AVC).
 *
 * We map the XAVC profile + class/bitrate-class to libx264 settings: intra-only
 * (keyint=1) for the *_INTRA_* profiles, 4:2:2 10-bit for the high-422 classes,
 * and the nominal class bitrate. True XAVC compliance (Sony stream/metadata
 * constraints) is not reproduced; we warn once.
 */
import type { VideoDescription, XavcSettings } from '@aws-sdk/client-mediaconvert';
import type { FramerateOut } from '@build/codecs/video/common';
import {
  effectiveFps,
  framerateArgs,
  framerateCoverage,
  interlaceArgs,
  interlaceCoverage,
  slowPalFilters,
} from '@build/codecs/video/common';
import type { VideoCodecOut } from '@build/codecs/video/index';
import type { JobContext } from '@build/context';
import type { SourcePlan } from '@build/inputs';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

// Recalibrated to match h264.ts (XAVC also encodes via libx264). XAVC targets
// high professional bitrates (25-480 Mbps) where quantization noise is small,
// so the over-hot top end bites less here than in 8 Mbps delivery -- but keep
// the mapping consistent across all libx264 paths. MEDIUM stays at x264 default.
const AQ_STRENGTH: Record<string, number> = {
  OFF: 0,
  LOW: 0.6,
  MEDIUM: 1.0,
  HIGH: 1.1,
  HIGHER: 1.2,
  MAX: 1.3,
};

// XavcClass-style enums -> nominal bitrate (bits/s).
const CLASS_BITRATE: Record<string, number> = {
  CLASS_50: 50_000_000,
  CLASS_100: 100_000_000,
  CLASS_200: 200_000_000,
  CLASS_300: 300_000_000,
  CLASS_480: 480_000_000,
};

// HD long-GOP bitrate classes.
const HD_BITRATE: Record<string, number> = {
  BITRATE_CLASS_25: 25_000_000,
  BITRATE_CLASS_35: 35_000_000,
  BITRATE_CLASS_50: 50_000_000,
};

// 4K long-GOP bitrate classes.
const UHD_BITRATE: Record<string, number> = {
  BITRATE_CLASS_100: 100_000_000,
  BITRATE_CLASS_140: 140_000_000,
  BITRATE_CLASS_200: 200_000_000,
};

export function buildXavc(
  xavcSettings: XavcSettings,
  videoDescription: VideoDescription,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
): VideoCodecOut {
  const codecArgs: KeyValueArg[] = [['c:v', 'libx264']];
  const filters: string[] = [];
  const x264Params: string[] = [];

  const framerateResult = framerateArgs(xavcSettings, jobContext, path);
  filters.push(...framerateResult.filters);
  filters.push(...slowPalFilters(xavcSettings.SlowPal, jobContext, path));

  // ---- entropy -------------------------------------------------------------
  if (xavcSettings.EntropyEncoding === 'CABAC') codecArgs.push(['coder:v', 'cabac']);
  else if (xavcSettings.EntropyEncoding === 'CAVLC') codecArgs.push(['coder:v', 'cavlc']);

  // ---- adaptive quantization ----------------------------------------------
  if (xavcSettings.AdaptiveQuantization && xavcSettings.AdaptiveQuantization !== 'AUTO') {
    if (xavcSettings.AdaptiveQuantization === 'OFF') codecArgs.push(['aq-mode:v', '0']);
    else codecArgs.push(['aq-mode:v', '1'], ['aq-strength:v', String(AQ_STRENGTH[xavcSettings.AdaptiveQuantization] ?? 1.0)]);
  }
  if (xavcSettings.SpatialAdaptiveQuantization === 'DISABLED' && !codecArgs.some(([key]) => key === 'aq-mode:v')) {
    codecArgs.push(['aq-mode:v', '0']);
  }
  if (xavcSettings.TemporalAdaptiveQuantization === 'DISABLED') x264Params.push('mbtree=0');

  // ---- softness ------------------------------------------------------------
  if (xavcSettings.Softness !== undefined && xavcSettings.Softness !== 0) {
    const deadzone = Math.round((xavcSettings.Softness / 128) * 32);
    x264Params.push(`deadzone-inter=${deadzone}`, `deadzone-intra=${deadzone}`);
  }

  // ---- profile dispatch ----------------------------------------------------
  const profile = xavcSettings.Profile;
  let twoPass: VideoCodecOut['twoPass'];
  let bitrate = 50_000_000;
  let pixFmt = 'yuv420p';
  let x264Profile = 'high';
  let intra = false;
  let vbr = false;

  const interlaceResult = interlaceArgs(xavcSettings.XavcHdProfileSettings ?? {}, jobContext, path);

  switch (profile) {
    case 'XAVC_HD_INTRA_CBG': {
      intra = true;
      pixFmt = 'yuv422p10le';
      x264Profile = 'high422';
      bitrate = CLASS_BITRATE[xavcSettings.XavcHdIntraCbgProfileSettings?.XavcClass ?? 'CLASS_100'] ?? 100_000_000;
      break;
    }
    case 'XAVC_4K_INTRA_CBG': {
      intra = true;
      pixFmt = 'yuv422p10le';
      x264Profile = 'high422';
      bitrate = CLASS_BITRATE[xavcSettings.Xavc4kIntraCbgProfileSettings?.XavcClass ?? 'CLASS_300'] ?? 300_000_000;
      break;
    }
    case 'XAVC_4K_INTRA_VBR': {
      intra = true;
      vbr = true;
      pixFmt = 'yuv422p10le';
      x264Profile = 'high422';
      bitrate = CLASS_BITRATE[xavcSettings.Xavc4kIntraVbrProfileSettings?.XavcClass ?? 'CLASS_300'] ?? 300_000_000;
      break;
    }
    case 'XAVC_HD': {
      const hdProfileSettings = xavcSettings.XavcHdProfileSettings;
      bitrate = HD_BITRATE[hdProfileSettings?.BitrateClass ?? 'BITRATE_CLASS_50'] ?? 50_000_000;
      pixFmt = 'yuv420p';
      x264Profile = 'high';
      applyLongGop(
        x264Params,
        codecArgs,
        hdProfileSettings,
        outputId,
        4,
        (twoPassSpec) => (twoPass = twoPassSpec),
        framerateResult,
        jobContext,
        path,
      );
      // HD profile carries its own interlace/telecine
      filters.push(...interlaceResult.filters);
      codecArgs.push(...interlaceResult.codecArgs);
      break;
    }
    case 'XAVC_4K':
    default: {
      const uhdProfileSettings = xavcSettings.Xavc4kProfileSettings;
      bitrate = UHD_BITRATE[uhdProfileSettings?.BitrateClass ?? 'BITRATE_CLASS_140'] ?? 140_000_000;
      // Console default CodecProfile: HIGH_422 (10-bit 4:2:2)
      if ((uhdProfileSettings?.CodecProfile ?? 'HIGH_422') === 'HIGH_422') {
        pixFmt = 'yuv422p10le';
        x264Profile = 'high422';
      } else {
        pixFmt = 'yuv420p';
        x264Profile = 'high';
      }
      applyLongGop(
        x264Params,
        codecArgs,
        uhdProfileSettings,
        outputId,
        8,
        (twoPassSpec) => (twoPass = twoPassSpec),
        framerateResult,
        jobContext,
        path,
      );
      break;
    }
  }

  if (intra) x264Params.push('keyint=1');

  codecArgs.push(['profile:v', x264Profile], ['pix_fmt:v', pixFmt]);
  if (vbr) {
    // LOW: the XAVC 4K_INTRA_VBR profile is variable-bitrate. Treat the class
    // bitrate as the AVERAGE target and let the peak rise (maxrate = 1.35x with
    // a 1-second VBV) instead of pinning b:v=maxrate=bufsize, which forces CBR
    // and defeats the VBR profile.
    const maxrate = Math.round(bitrate * 1.35);
    codecArgs.push(['b:v', String(bitrate)], ['maxrate:v', String(maxrate)], ['bufsize:v', String(maxrate)]);
  } else {
    codecArgs.push(['b:v', String(bitrate)], ['maxrate:v', String(bitrate)], ['bufsize:v', String(bitrate)]);
  }
  if (!codecArgs.some(([key]) => key === 'preset:v')) codecArgs.push(['preset:v', 'slow']);
  if (x264Params.length > 0) codecArgs.push(['x264-params:v', x264Params.join(':')]);

  jobContext.warn(
    `${path}`,
    'XAVC approximated with libx264; Sony XAVC stream constraints and metadata signaling are not reproduced.',
    'partial',
  );

  return { codecArgs, filters, twoPass };
}

/** Apply the long-GOP profile sub-settings shared by XAVC_HD and XAVC_4K. */
function applyLongGop(
  x264Params: string[],
  codecArgs: KeyValueArg[],
  profileSettingsInput:
    | {
        FlickerAdaptiveQuantization?: string;
        GopBReference?: string;
        GopClosedCadence?: number;
        HrdBufferSize?: number;
        QualityTuningLevel?: string;
        Slices?: number;
      }
    | undefined,
  outputId: string,
  defaultSlices: number,
  setTwoPass: (twoPassSpec: VideoCodecOut['twoPass']) => void,
  framerateResult: FramerateOut,
  jobContext: JobContext,
  path: string,
): void {
  const profileSettings = profileSettingsInput ?? {};
  // M2: XAVC long-GOP has a defined GOP structure. The profile settings expose
  // no GopSize, so emit the XAVC-L spec default of a 1-second GOP (keyint = fps)
  // instead of letting x264 fall back to its 250-frame default keyint.
  const keyint = Math.max(1, Math.round(effectiveFps(framerateResult, jobContext, path)));
  x264Params.push(`keyint=${keyint}`);
  if (profileSettings.FlickerAdaptiveQuantization === 'ENABLED') x264Params.push('aq-mode=2');
  // Console default GopBReference: DISABLED (x264's own default is normal)
  if (profileSettings.GopBReference === 'ENABLED') x264Params.push('b-pyramid=normal');
  else x264Params.push('b-pyramid=none');
  // Console default GopClosedCadence: 1 == x264 closed-GOP default
  if (profileSettings.GopClosedCadence === 0) x264Params.push('open-gop=1');
  if (profileSettings.HrdBufferSize) {
    const bufsizeIndex = codecArgs.findIndex(([key]) => key === 'bufsize:v');
    if (bufsizeIndex >= 0) codecArgs[bufsizeIndex] = ['bufsize:v', String(profileSettings.HrdBufferSize)];
    else codecArgs.push(['bufsize:v', String(profileSettings.HrdBufferSize)]);
  }
  // Console default Slices: 4 (HD) / 8 (4K)
  codecArgs.push(['slices:v', String(profileSettings.Slices ?? defaultSlices)]);
  switch (profileSettings.QualityTuningLevel) {
    case 'SINGLE_PASS_HQ':
      codecArgs.push(['preset:v', 'slow']);
      break;
    case 'MULTI_PASS_HQ':
      codecArgs.push(['preset:v', 'slow']);
      setTwoPass({ mode: 'generic', logId: outputId });
      break;
  }
}

export const coverage: CoverageDecl = {
  ...framerateCoverage('XavcSettings'),
  'XavcSettings.AdaptiveQuantization': handled('x264 aq-mode/aq-strength'),
  'XavcSettings.EntropyEncoding': handled('-coder cabac/cavlc'),
  'XavcSettings.Profile': handled('dispatches to HD/4K (long-GOP) or *_INTRA settings'),
  'XavcSettings.SlowPal': handled('setpts retime + fps=25'),
  'XavcSettings.Softness': handled('x264 deadzone approximation'),
  'XavcSettings.SpatialAdaptiveQuantization': handled('x264 aq-mode'),
  'XavcSettings.TemporalAdaptiveQuantization': handled('x264 mbtree'),
  'XavcSettings.Xavc4kIntraCbgProfileSettings': handled(),
  'XavcSettings.Xavc4kIntraVbrProfileSettings': handled(),
  'XavcSettings.Xavc4kProfileSettings': handled(),
  'XavcSettings.XavcHdIntraCbgProfileSettings': handled(),
  'XavcSettings.XavcHdProfileSettings': handled(),
  'XavcSettings.PerFrameMetrics': unsupported(
    'per-frame quality metric reporting is a MediaConvert analysis feature, not an encode parameter',
  ),

  'Xavc4kIntraCbgProfileSettings.XavcClass': handled('class -> nominal bitrate'),
  'Xavc4kIntraVbrProfileSettings.XavcClass': handled('class -> nominal bitrate'),
  'XavcHdIntraCbgProfileSettings.XavcClass': handled('class -> nominal bitrate'),

  'Xavc4kProfileSettings.BitrateClass': handled('class -> nominal bitrate'),
  'Xavc4kProfileSettings.CodecProfile': handled('high vs high422 + pix_fmt (default HIGH_422)'),
  'Xavc4kProfileSettings.FlickerAdaptiveQuantization': handled('x264 aq-mode=2'),
  'Xavc4kProfileSettings.GopBReference': handled('x264 b-pyramid'),
  'Xavc4kProfileSettings.GopClosedCadence': handled('x264 open-gop'),
  'Xavc4kProfileSettings.HrdBufferSize': handled('-bufsize:v'),
  'Xavc4kProfileSettings.QualityTuningLevel': handled('-preset + two-pass'),
  'Xavc4kProfileSettings.Slices': handled('-slices:v'),

  ...interlaceCoverage('XavcHdProfileSettings', { scanType: false }),
  'XavcHdProfileSettings.BitrateClass': handled('class -> nominal bitrate'),
  'XavcHdProfileSettings.FlickerAdaptiveQuantization': handled('x264 aq-mode=2'),
  'XavcHdProfileSettings.GopBReference': handled('x264 b-pyramid'),
  'XavcHdProfileSettings.GopClosedCadence': handled('x264 open-gop'),
  'XavcHdProfileSettings.HrdBufferSize': handled('-bufsize:v'),
  'XavcHdProfileSettings.QualityTuningLevel': handled('-preset + two-pass'),
  'XavcHdProfileSettings.Slices': handled('-slices:v'),
};
