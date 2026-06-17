/**
 * VideoDescription.VideoPreprocessors -> filters + extra codec args.
 * (color corrector, deinterlacer, noise reducer, image inserter, timecode
 * burn-in, dolby vision, hdr10+, partner watermarking)
 */
import type {
  ColorCorrector,
  Deinterlacer,
  Hdr10Metadata,
  NoiseReducer,
  TimecodeBurnin,
  VideoPreprocessor,
} from '@aws-sdk/client-mediaconvert';
import { JobContext } from '@build/context';
import { applyImageInserter } from '@build/filters/image-inserter';
import { overlayBaseMatrix } from '@build/filters/overlay-colorspace';
import type { SourcePlan } from '@build/inputs';
import { getTimecodeStart } from '@build/job-level';
import { handled, unsupported, unsupportedAll, type CoverageDecl } from '@registry/helpers';
import type { FilterStep, KeyValueArg } from '@types';

export interface PreprocessorOut {
  /** extra per-stream codec args (e.g. HDR mastering metadata) */
  codecExtraArgs: KeyValueArg[];
}

export function applyVideoPreprocessors(
  preprocessor: VideoPreprocessor,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  filters: FilterStep[],
  path: string,
): PreprocessorOut {
  const codecExtraArgs: KeyValueArg[] = [];

  // Order mirrors MediaConvert's preprocessing pipeline: deinterlace, denoise,
  // colour, then overlays/timecode last so they are not blurred/regraded.
  if (preprocessor.Deinterlacer) {
    applyDeinterlacer(preprocessor.Deinterlacer, jobContext, filters, `${path}.Deinterlacer`);
  }
  if (preprocessor.NoiseReducer) {
    applyNoiseReducer(preprocessor.NoiseReducer, jobContext, filters, `${path}.NoiseReducer`);
  }
  if (preprocessor.ColorCorrector) {
    applyColorCorrector(preprocessor.ColorCorrector, jobContext, sourcePlan, filters, codecExtraArgs, `${path}.ColorCorrector`);
  }
  if (preprocessor.DolbyVision) {
    // whole-feature gap; the registry walker emits the unsupported warning.
  }
  if (preprocessor.Hdr10Plus) {
    // whole-feature gap; the registry walker emits the unsupported warning.
  }
  if (preprocessor.PartnerWatermarking) {
    // whole-feature gap; the registry walker emits the unsupported warning.
  }
  if (preprocessor.ImageInserter) {
    // The overlay composites AFTER any ColorCorrector.ColorSpaceConversion, so
    // the base may already be retagged to the conversion target; otherwise it
    // carries input 0's matrix (MediaConvert takes colour from the first input).
    const baseMatrix = overlayBaseMatrix(jobContext, {
      inputIndex: 0,
      videoSelector: jobContext.settings.Inputs?.[0]?.VideoSelector,
      colorSpaceConversion: preprocessor.ColorCorrector?.ColorSpaceConversion,
    });
    applyImageInserter(filters, preprocessor.ImageInserter, jobContext, `${path}.ImageInserter`, baseMatrix);
  }
  if (preprocessor.TimecodeBurnin) {
    applyTimecodeBurnin(preprocessor.TimecodeBurnin, jobContext, filters, `${path}.TimecodeBurnin`);
  }

  return { codecExtraArgs };
}

// ------------------------------------------------------------ ColorCorrector
function applyColorCorrector(
  colorCorrector: ColorCorrector,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  filters: FilterStep[],
  codecExtraArgs: KeyValueArg[],
  path: string,
): void {
  // ---- eq (brightness/contrast/saturation) — 50 is the neutral midpoint
  const eqFilters: string[] = [];
  if (colorCorrector.Brightness !== undefined && colorCorrector.Brightness !== 50) {
    // M7: ffmpeg eq brightness is an additive offset on a 0..1 signal whose
    // useful range is roughly +-0.3 (a full +1.0 washes the image to white).
    // MediaConvert's 1..100 (50 neutral) is far gentler, so scale the mapped
    // offset down by 0.3: ((B-50)/50)*0.3. This is an approximation.
    eqFilters.push(`brightness=${(((colorCorrector.Brightness - 50) / 50) * 0.3).toFixed(4)}`);
    jobContext.warn(
      `${path}.Brightness`,
      'Brightness mapped to eq brightness with a 0.3 scale factor; the exact MediaConvert curve is not published, so this is an approximation.',
      'partial',
    );
  }
  if (colorCorrector.Contrast !== undefined && colorCorrector.Contrast !== 50) {
    // map 1..100 -> ~0..2 (eq contrast multiplier; 50 -> 1.0)
    eqFilters.push(`contrast=${(colorCorrector.Contrast / 50).toFixed(4)}`);
  }
  if (colorCorrector.Saturation !== undefined && colorCorrector.Saturation !== 50) {
    // map 1..100 -> 0..2 (eq saturation multiplier; 50 -> 1.0)
    eqFilters.push(`saturation=${(colorCorrector.Saturation / 50).toFixed(4)}`);
  }
  if (eqFilters.length > 0) filters.push(`eq=${eqFilters.join(':')}`);

  // ---- hue in degrees
  if (colorCorrector.Hue !== undefined && colorCorrector.Hue !== 0) {
    filters.push(`hue=h=${colorCorrector.Hue}`);
  }

  // ---- colour-space conversion (zscale chains)
  if (colorCorrector.ColorSpaceConversion && colorCorrector.ColorSpaceConversion !== 'NONE') {
    applyColorSpaceConversion(colorCorrector, jobContext, sourcePlan, filters, codecExtraArgs, path);
  }

  // ---- HDR10 mastering metadata (x265 master-display / max-cll)
  if (colorCorrector.Hdr10Metadata) {
    const masterDisplayParams = masterDisplayParam(colorCorrector.Hdr10Metadata);
    if (masterDisplayParams) {
      codecExtraArgs.push(['x265-params:v', masterDisplayParams]);
      jobContext.warn(
        `${path}.Hdr10Metadata`,
        'HDR10 mastering metadata is written via -x265-params (master-display/max-cll); this applies to HEVC/x265 outputs only and, if the codec also sets -x265-params, the two must be merged manually.',
        'note',
      );
    }
  }

  // ---- sample-range conversion
  switch (colorCorrector.SampleRangeConversion) {
    case 'LIMITED_RANGE_SQUEEZE':
      filters.push('zscale=range=limited');
      break;
    case 'LIMITED_RANGE_CLIP': {
      const clipLimits = colorCorrector.ClipLimits;
      if (clipLimits && (clipLimits.MinimumYUV !== undefined || clipLimits.MaximumYUV !== undefined)) {
        const minimumYuv = clipLimits.MinimumYUV ?? 64;
        const maximumYuv = clipLimits.MaximumYUV ?? 940;
        filters.push(`limiter=min=${minimumYuv}:max=${maximumYuv}`);
      } else {
        filters.push('limiter=min=64:max=940');
      }
      if (
        colorCorrector.ClipLimits &&
        (colorCorrector.ClipLimits.MinimumRGBTolerance !== undefined || colorCorrector.ClipLimits.MaximumRGBTolerance !== undefined)
      ) {
        jobContext.warn(
          `${path}.ClipLimits`,
          'RGB out-of-gamut tolerance correction is approximated by a luma/chroma limiter; ffmpeg has no separate RGB-domain clip for YUV video.',
          'partial',
        );
      }
      break;
    }
  }

  if (colorCorrector.MaxLuminance !== undefined) {
    // used as the nominal peak (npl) hint for tone mapping; recorded only when
    // a conversion is active (handled in applyColorSpaceConversion).
  }
}

function applyColorSpaceConversion(
  colorCorrector: ColorCorrector,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  filters: FilterStep[],
  codecExtraArgs: KeyValueArg[],
  path: string,
): void {
  const targetColorSpace = colorCorrector.ColorSpaceConversion!;
  // peak luminance for tone mapping: ColorCorrector.MaxLuminance and
  // VideoSelector.MaxLuminance are both in 0.0001-nit units; fall back to
  // 1000 nits (== the console default 10000000).
  const nominalPeakLuminance =
    (colorCorrector.MaxLuminance !== undefined ? colorCorrector.MaxLuminance / 10000 : undefined) ??
    (sourcePlan.maxLuminance !== undefined ? sourcePlan.maxLuminance / 10000 : undefined) ??
    1000;
  const toneMapper = colorCorrector.HdrToSdrToneMapper === 'PRESERVE_DETAILS' ? 'mobius' : 'hable';

  // probe-derived source transfer: lets us skip tone mapping for SDR sources
  // and skip the inverse step when the source is already HDR.
  const sourceTransfer = sourcePlan.colorTrc;
  const isHdrSource = sourceTransfer === 'smpte2084' || sourceTransfer === 'arib-std-b67';
  const isSdrKnown = sourceTransfer !== null && !isHdrSource;

  switch (targetColorSpace) {
    case 'FORCE_HDR10':
      if (isHdrSource) {
        // already HDR: convert primaries/transfer without the linear round-trip
        filters.push('zscale=p=bt2020:t=smpte2084:m=bt2020nc:r=tv', 'format=yuv420p10le');
        jobContext.warn(path, `HDR source (${sourceTransfer}) converted to HDR10 without tone mapping (probe).`, 'note');
      } else {
        // SDR/unknown -> HDR10 (BT.2020 / PQ). Does not extend dynamic range.
        filters.push('zscale=t=linear:npl=100', 'tonemap=clip', 'zscale=p=bt2020:t=smpte2084:m=bt2020nc:r=tv', 'format=yuv420p10le');
        jobContext.warn(
          path,
          'SDR-to-HDR10 conversion only re-tags colour to BT.2020/PQ; ffmpeg cannot synthesize additional dynamic range, so the result looks like the SDR source.',
          'partial',
        );
      }
      codecExtraArgs.push(['color_primaries:v', 'bt2020'], ['color_trc:v', 'smpte2084'], ['colorspace:v', 'bt2020nc']);
      break;

    case 'FORCE_HLG_2020':
      if (isHdrSource) {
        filters.push('zscale=p=bt2020:t=arib-std-b67:m=bt2020nc:r=tv', 'format=yuv420p10le');
        jobContext.warn(path, `HDR source (${sourceTransfer}) converted to HLG without tone mapping (probe).`, 'note');
      } else {
        filters.push('zscale=t=linear:npl=100', 'tonemap=clip', 'zscale=p=bt2020:t=arib-std-b67:m=bt2020nc:r=tv', 'format=yuv420p10le');
        jobContext.warn(
          path,
          'SDR-to-HLG conversion only re-tags colour to BT.2020/HLG; dynamic range is not extended by ffmpeg.',
          'partial',
        );
      }
      codecExtraArgs.push(['color_primaries:v', 'bt2020'], ['color_trc:v', 'arib-std-b67'], ['colorspace:v', 'bt2020nc']);
      break;

    case 'FORCE_709':
      if (isSdrKnown) {
        // probe says SDR: plain matrix/primaries conversion, no tone mapping
        filters.push('zscale=p=bt709:t=bt709:m=bt709:r=tv', 'format=yuv420p');
        jobContext.warn(path, `SDR source (${sourceTransfer}): converted to BT.709 without tone mapping (probe).`, 'note');
      } else {
        // HDR or unknown: linear round-trip + tone map
        filters.push(
          'zscale=t=linear:npl=' + Math.round(nominalPeakLuminance),
          `tonemap=${toneMapper}`,
          'zscale=p=bt709:t=bt709:m=bt709:r=tv',
          'format=yuv420p',
        );
        jobContext.warn(
          path,
          'Conversion to BT.709 uses zscale tone mapping; for HDR sources this is an approximation of a manual HDR-to-SDR regrade.',
          'partial',
        );
      }
      codecExtraArgs.push(['color_primaries:v', 'bt709'], ['color_trc:v', 'bt709'], ['colorspace:v', 'bt709']);
      break;

    case 'FORCE_601':
      if (isSdrKnown) {
        filters.push('zscale=p=smpte170m:t=smpte170m:m=smpte170m:r=tv', 'format=yuv420p');
        jobContext.warn(path, `SDR source (${sourceTransfer}): converted to BT.601 without tone mapping (probe).`, 'note');
      } else {
        filters.push(
          'zscale=t=linear:npl=' + Math.round(nominalPeakLuminance),
          `tonemap=${toneMapper}`,
          'zscale=p=smpte170m:t=smpte170m:m=smpte170m:r=tv',
          'format=yuv420p',
        );
        jobContext.warn(path, 'Conversion to BT.601 uses zscale tone mapping; for HDR sources this is an approximation.', 'partial');
      }
      codecExtraArgs.push(['color_primaries:v', 'smpte170m'], ['color_trc:v', 'smpte170m'], ['colorspace:v', 'smpte170m']);
      break;

    case 'FORCE_P3DCI':
      // zscale has no SMPTE-428 (DCI gamma 2.6) transfer, so the conversion uses
      // a bt709 transfer for the pixel math and the output is *tagged* smpte428
      // to match MediaConvert's container tags. r=tv pins limited range like the
      // other branches (zscale's default could emit full-range, shifting luma).
      if (isSdrKnown) {
        filters.push('zscale=p=smpte431:t=bt709:m=bt709:r=tv', 'format=yuv420p10le');
        jobContext.warn(
          path,
          `SDR source (${sourceTransfer}): converted to DCI-P3 primaries without tone mapping (probe); SMPTE-428 gamma approximated as bt709.`,
          'note',
        );
      } else {
        // HDR/unknown: tone map to SDR first, then remap to DCI-P3 primaries.
        filters.push(
          'zscale=t=linear:npl=' + Math.round(nominalPeakLuminance),
          `tonemap=${toneMapper}`,
          'zscale=p=smpte431:t=bt709:m=bt709:r=tv',
          'format=yuv420p10le',
        );
        jobContext.warn(
          path,
          'P3DCI conversion tone maps HDR to SDR and sets DCI-P3 primaries; SMPTE-428 transfer is approximated as bt709 (zscale has no SMPTE-428 transfer).',
          'partial',
        );
      }
      codecExtraArgs.push(['color_primaries:v', 'smpte431'], ['color_trc:v', 'smpte428'], ['colorspace:v', 'bt709']);
      break;

    case 'FORCE_P3D65_SDR':
      // r=tv pins limited range (see FORCE_P3DCI); otherwise zscale may emit
      // full-range samples that diverge from MediaConvert's limited output.
      filters.push('zscale=p=smpte432:t=bt709:m=bt709:r=tv', 'format=yuv420p');
      codecExtraArgs.push(['color_primaries:v', 'smpte432'], ['color_trc:v', 'bt709'], ['colorspace:v', 'bt709']);
      jobContext.warn(path, 'Display-P3 (SDR) conversion sets P3-D65 primaries with an sRGB/709 transfer.', 'note');
      break;

    case 'FORCE_P3D65_HDR':
      filters.push(
        'zscale=t=linear:npl=' + Math.round(nominalPeakLuminance),
        `tonemap=${toneMapper}`,
        'zscale=p=smpte432:t=smpte2084:m=bt2020nc:r=tv',
        'format=yuv420p10le',
      );
      codecExtraArgs.push(['color_primaries:v', 'smpte432'], ['color_trc:v', 'smpte2084'], ['colorspace:v', 'bt2020nc']);
      jobContext.warn(
        path,
        'Display-P3 (HDR) conversion sets P3-D65 primaries with a PQ transfer; tone mapping is applied for HDR sources.',
        'partial',
      );
      break;
  }
}

/** Build an x265 master-display + max-cll param string from Hdr10Metadata. */
function masterDisplayParam(hdr10Metadata: Hdr10Metadata): string {
  // Console defaults: BT.2020 primaries, D65 white point, 1000 nit max /
  // 0.001 nit min luminance. MediaConvert fills these for every omitted
  // field whenever the Hdr10Metadata block is present, so do the same.
  // MaxContentLightLevel / MaxFrameAverageLightLevel have NO default
  // (user-confirmed): max-cll is only written when one of them is set.
  const masterDisplay =
    `G(${hdr10Metadata.GreenPrimaryX ?? 13250},${hdr10Metadata.GreenPrimaryY ?? 34500})` +
    `B(${hdr10Metadata.BluePrimaryX ?? 7500},${hdr10Metadata.BluePrimaryY ?? 3000})` +
    `R(${hdr10Metadata.RedPrimaryX ?? 34000},${hdr10Metadata.RedPrimaryY ?? 16000})` +
    `WP(${hdr10Metadata.WhitePointX ?? 15635},${hdr10Metadata.WhitePointY ?? 16450})` +
    `L(${hdr10Metadata.MaxLuminance ?? 10000000},${hdr10Metadata.MinLuminance ?? 10})`;
  const params = [`master-display=${masterDisplay}`];
  if (hdr10Metadata.MaxContentLightLevel !== undefined || hdr10Metadata.MaxFrameAverageLightLevel !== undefined) {
    params.push(`max-cll=${hdr10Metadata.MaxContentLightLevel ?? 0},${hdr10Metadata.MaxFrameAverageLightLevel ?? 0}`);
  }
  return params.join(':');
}

// ------------------------------------------------------------- Deinterlacer
function applyDeinterlacer(deinterlacer: Deinterlacer, jobContext: JobContext, filters: FilterStep[], path: string): void {
  // Mode selects the overall behaviour first.
  if (deinterlacer.Mode === 'INVERSE_TELECINE') {
    filters.push('fieldmatch', 'decimate');
    if (deinterlacer.Algorithm || deinterlacer.Control) {
      jobContext.warn(
        `${path}.Mode`,
        'Inverse telecine uses fieldmatch+decimate; the Algorithm/Control deinterlacing options do not apply in this mode.',
        'note',
      );
    }
    return;
  }

  // deint scope: NORMAL only deinterlaces flagged-interlaced frames; FORCE all.
  const deinterlaceScope = deinterlacer.Control === 'FORCE_ALL_FRAMES' ? 'all' : 'interlaced';

  switch (deinterlacer.Algorithm) {
    case 'INTERPOLATE':
      filters.push(`yadif=mode=send_frame:deint=${deinterlaceScope}`);
      break;
    case 'INTERPOLATE_TICKER':
      filters.push(`yadif=mode=send_frame:deint=${deinterlaceScope}`);
      jobContext.warn(
        `${path}.Algorithm`,
        'INTERPOLATE_TICKER (interpolation tuned for scrolling tickers) is approximated with plain yadif; ffmpeg has no ticker-aware mode.',
        'partial',
      );
      break;
    case 'BLEND':
      filters.push(`bwdif=mode=send_frame:deint=${deinterlaceScope}`);
      jobContext.warn(
        `${path}.Algorithm`,
        'BLEND field combination is approximated with bwdif (motion-adaptive); ffmpeg has no plain field-blend deinterlacer that honours frame flags.',
        'partial',
      );
      break;
    case 'BLEND_TICKER':
      filters.push(`bwdif=mode=send_frame:deint=${deinterlaceScope}`);
      jobContext.warn(
        `${path}.Algorithm`,
        'BLEND_TICKER is approximated with bwdif; neither field-blend nor ticker tuning is available in ffmpeg.',
        'partial',
      );
      break;
    case 'LINEAR_INTERPOLATION':
      filters.push(`bwdif=mode=send_frame:deint=${deinterlaceScope}`);
      jobContext.warn(
        `${path}.Algorithm`,
        'LINEAR_INTERPOLATION is approximated with bwdif; ffmpeg has no pure linear field interpolation deinterlacer.',
        'partial',
      );
      break;
    default:
      filters.push(`yadif=mode=send_frame:deint=${deinterlaceScope}`);
  }

  if (deinterlacer.Mode === 'ADAPTIVE') {
    jobContext.warn(
      `${path}.Mode`,
      'ADAPTIVE (interpolate only where needed) maps to yadif/bwdif deinterlacing flagged-interlaced frames; full content-adaptive switching is not available.',
      'note',
    );
  }
}

// ------------------------------------------------------------- NoiseReducer
function applyNoiseReducer(noiseReducer: NoiseReducer, jobContext: JobContext, filters: FilterStep[], path: string): void {
  switch (noiseReducer.Filter) {
    case 'BILATERAL':
      filters.push(`bilateral=sigmaS=${1 + (noiseReducer.FilterSettings?.Strength ?? 1) * 2}:sigmaR=0.1`);
      break;
    case 'MEAN':
      filters.push('avgblur=3');
      break;
    case 'GAUSSIAN':
      filters.push(`gblur=sigma=${(0.5 + (noiseReducer.FilterSettings?.Strength ?? 1) * 0.5).toFixed(2)}`);
      break;
    case 'LANCZOS':
      filters.push(`gblur=sigma=${(0.5 + (noiseReducer.FilterSettings?.Strength ?? 1) * 0.5).toFixed(2)}`);
      jobContext.warn(
        `${path}.Filter`,
        'LANCZOS is a scaler-based noise reduction with no direct ffmpeg filter equivalent; approximated with a light gaussian blur.',
        'partial',
      );
      break;
    case 'SHARPEN':
      filters.push(`unsharp=5:5:${(0.3 + (noiseReducer.FilterSettings?.Strength ?? 1) * 0.3).toFixed(2)}`);
      break;
    case 'CONSERVE':
      filters.push('median=radius=1');
      jobContext.warn(
        `${path}.Filter`,
        'CONSERVE (edge-preserving smoothing) is approximated with a small-radius median filter.',
        'partial',
      );
      break;
    case 'SPATIAL':
      applySpatial(noiseReducer, jobContext, filters, path);
      break;
    case 'TEMPORAL':
      applyTemporal(noiseReducer, jobContext, filters, path);
      break;
    default:
      // no Filter set but settings present -> default to spatial hqdn3d
      if (noiseReducer.SpatialFilterSettings) applySpatial(noiseReducer, jobContext, filters, path);
      else if (noiseReducer.TemporalFilterSettings) applyTemporal(noiseReducer, jobContext, filters, path);
      else if (noiseReducer.FilterSettings) filters.push('hqdn3d');
  }
}

function applySpatial(noiseReducer: NoiseReducer, jobContext: JobContext, filters: FilterStep[], path: string): void {
  const spatialSettings = noiseReducer.SpatialFilterSettings ?? {};
  const strength = spatialSettings.Strength ?? 0;
  // map MediaConvert strength (0..16-ish) to hqdn3d luma/chroma spatial values
  const lumaStrength = (strength / 16) * 10;
  filters.push(`hqdn3d=${lumaStrength.toFixed(2)}:${(lumaStrength * 0.75).toFixed(2)}:0:0`);
  if (spatialSettings.PostFilterSharpenStrength !== undefined && spatialSettings.PostFilterSharpenStrength > 0) {
    const sharpenAmount = (spatialSettings.PostFilterSharpenStrength / 3) * 1.0;
    filters.push(`unsharp=5:5:${sharpenAmount.toFixed(2)}`);
  }
  if (spatialSettings.Speed !== undefined) {
    jobContext.warn(
      `${path}.SpatialFilterSettings.Speed`,
      'Spatial filter speed/quality tradeoff is not exposed by hqdn3d; the setting is ignored.',
      'note',
    );
  }
}

function applyTemporal(noiseReducer: NoiseReducer, jobContext: JobContext, filters: FilterStep[], path: string): void {
  const temporalSettings = noiseReducer.TemporalFilterSettings ?? {};
  const strength = temporalSettings.Strength ?? 0;
  // hqdn3d temporal-luma/chroma parameters (3rd/4th args)
  const temporalStrength = (strength / 16) * 9;
  filters.push(`hqdn3d=0:0:${temporalStrength.toFixed(2)}:${(temporalStrength * 0.75).toFixed(2)}`);
  if (
    temporalSettings.PostTemporalSharpening === 'ENABLED' ||
    (temporalSettings.PostTemporalSharpening === 'AUTO' && temporalSettings.PostTemporalSharpeningStrength)
  ) {
    const sharpenMap: Record<string, number> = { LOW: 0.3, MEDIUM: 0.6, HIGH: 1.0 };
    const sharpenAmount = sharpenMap[temporalSettings.PostTemporalSharpeningStrength ?? 'MEDIUM'] ?? 0.6;
    filters.push(`unsharp=5:5:${sharpenAmount.toFixed(2)}`);
  }
  if (temporalSettings.AggressiveMode !== undefined && temporalSettings.AggressiveMode > 0) {
    jobContext.warn(
      `${path}.TemporalFilterSettings.AggressiveMode`,
      'Aggressive temporal mode for complex motion is not separately tunable in hqdn3d; stronger filtering is approximated via Strength only.',
      'note',
    );
  }
  if (temporalSettings.Speed !== undefined) {
    jobContext.warn(
      `${path}.TemporalFilterSettings.Speed`,
      'Temporal filter speed/quality tradeoff is not exposed by hqdn3d; the setting is ignored.',
      'note',
    );
  }
}

// ------------------------------------------------------------ TimecodeBurnin
function applyTimecodeBurnin(timecodeBurnin: TimecodeBurnin, jobContext: JobContext, filters: FilterStep[], path: string): void {
  const start = getTimecodeStart(jobContext) ?? '00:00:00:00';
  const timecodeText = start.replace(/[:;]/g, '\\:');
  const fontSize = timecodeBurnin.FontSize ?? 10; // console default
  // LOW/NOTE: the running timecode counts at the timeline (input) fps. When the
  // output uses frame-rate conversion (FRC), MediaConvert burns the timecode at
  // the OUTPUT fps. The output codec's resolved fps is not available at this
  // preprocessor stage, so we use timelineFps and warn; for non-FRC jobs (the
  // common case) the two rates are identical.
  const rate = jobContext.timelineFps;

  const prefix = timecodeBurnin.Prefix ? `${timecodeBurnin.Prefix} ` : '';
  const text = prefix.replace(/([:\\'])/g, '\\$1');

  const { x, y } = timecodePosition(timecodeBurnin.Position ?? 'TOP_CENTER'); // console default

  filters.push(
    `drawtext=text='${text}':timecode='${timecodeText}':rate=${rate}:fontsize=${fontSize}:fontcolor=white:box=1:boxcolor=black@0.5:x=${x}:y=${y}`,
  );
  if (!jobContext.timelineFpsFromProbe) {
    jobContext.warn(
      path,
      `Timecode burn-in uses ${rate} fps (the assumeFramerate option) for the running timecode; probe the input or set assumeFramerate to match the output frame rate.`,
      'note',
    );
  }
}

function timecodePosition(position: string | undefined): { x: string; y: string } {
  const left = '10';
  const center = '(w-text_w)/2';
  const right = 'w-text_w-10';
  const top = '10';
  const middle = '(h-text_h)/2';
  const bottom = 'h-text_h-10';
  switch (position) {
    case 'TOP_LEFT':
      return { x: left, y: top };
    case 'TOP_CENTER':
      return { x: center, y: top };
    case 'TOP_RIGHT':
      return { x: right, y: top };
    case 'MIDDLE_LEFT':
      return { x: left, y: middle };
    case 'MIDDLE_CENTER':
      return { x: center, y: middle };
    case 'MIDDLE_RIGHT':
      return { x: right, y: middle };
    case 'BOTTOM_LEFT':
      return { x: left, y: bottom };
    case 'BOTTOM_RIGHT':
      return { x: right, y: bottom };
    case 'BOTTOM_CENTER':
    default:
      return { x: center, y: bottom };
  }
}

// ----------------------------------------------------------------- coverage
export const coverage: CoverageDecl = {
  // ---- VideoPreprocessor
  'VideoPreprocessor.ColorCorrector': handled('eq/hue/zscale + HDR metadata'),
  'VideoPreprocessor.Deinterlacer': handled('yadif/bwdif/fieldmatch'),
  'VideoPreprocessor.NoiseReducer': handled('hqdn3d/bilateral/gblur/unsharp/median'),
  'VideoPreprocessor.ImageInserter': handled('overlay via movie source'),
  'VideoPreprocessor.TimecodeBurnin': handled('drawtext timecode'),
  'VideoPreprocessor.DolbyVision': unsupported('Dolby Vision RPU generation/processing requires licensed Dolby tools'),
  'VideoPreprocessor.Hdr10Plus': unsupported('HDR10+ dynamic metadata requires an external metadata JSON; ffmpeg cannot derive it'),
  'VideoPreprocessor.PartnerWatermarking': unsupported('NexGuard forensic watermarking is licensed Nagra technology'),

  // ---- ColorCorrector
  'ColorCorrector.Brightness': handled('eq=brightness'),
  'ColorCorrector.Contrast': handled('eq=contrast'),
  'ColorCorrector.Saturation': handled('eq=saturation'),
  'ColorCorrector.Hue': handled('hue=h'),
  'ColorCorrector.ColorSpaceConversion': handled('zscale primaries/transfer/matrix chains'),
  'ColorCorrector.Hdr10Metadata': handled('x265 master-display/max-cll'),
  'ColorCorrector.HdrToSdrToneMapper': handled('zscale tonemap operator (hable/mobius)'),
  'ColorCorrector.MaxLuminance': handled('zscale npl (nominal peak) for tone mapping'),
  'ColorCorrector.SampleRangeConversion': handled('zscale range squeeze / limiter clip'),
  'ColorCorrector.SdrReferenceWhiteLevel': unsupported(
    'SDR reference white-level correction for HDR10 outputs is not expressible in ffmpeg colour filters',
  ),
  'ColorCorrector.ClipLimits': handled(),

  // ---- ClipLimits
  'ClipLimits.MinimumYUV': handled('limiter=min'),
  'ClipLimits.MaximumYUV': handled('limiter=max'),
  'ClipLimits.MinimumRGBTolerance': handled('approximated by the luma/chroma limiter (warned)'),
  'ClipLimits.MaximumRGBTolerance': handled('approximated by the luma/chroma limiter (warned)'),

  // ---- Deinterlacer
  'Deinterlacer.Algorithm': handled('yadif/bwdif selection with per-value approximations'),
  'Deinterlacer.Control': handled('yadif/bwdif deint=all vs interlaced'),
  'Deinterlacer.Mode': handled('inverse telecine -> fieldmatch+decimate; deinterlace/adaptive -> yadif'),

  // ---- DolbyVision (whole feature)
  ...unsupportedAll(
    'DolbyVision',
    'Dolby Vision RPU generation/processing requires licensed Dolby tools; x265 dolby-vision-profile needs an RPU file',
  ),
  ...unsupportedAll('DolbyVisionLevel6Metadata', 'Dolby Vision L6 metadata requires licensed Dolby tools and an RPU file'),

  // ---- Hdr10Plus (whole feature)
  ...unsupportedAll('Hdr10Plus', 'HDR10+ dynamic metadata requires a metadata JSON (x265 dhdr10-info); ffmpeg cannot derive it'),

  // ---- NoiseReducer
  'NoiseReducer.Filter': handled('dispatch to bilateral/avgblur/gblur/unsharp/median/hqdn3d'),
  'NoiseReducer.FilterSettings': handled('scales the chosen filter strength'),
  'NoiseReducer.SpatialFilterSettings': handled('hqdn3d spatial + optional unsharp'),
  'NoiseReducer.TemporalFilterSettings': handled('hqdn3d temporal + optional unsharp'),

  'NoiseReducerFilterSettings.Strength': handled('scales bilateral/gblur/unsharp strength'),

  'NoiseReducerSpatialFilterSettings.Strength': handled('hqdn3d spatial luma/chroma'),
  'NoiseReducerSpatialFilterSettings.PostFilterSharpenStrength': handled('post unsharp'),
  'NoiseReducerSpatialFilterSettings.Speed': handled('no hqdn3d equivalent; ignored (warned)'),

  'NoiseReducerTemporalFilterSettings.Strength': handled('hqdn3d temporal luma/chroma'),
  'NoiseReducerTemporalFilterSettings.PostTemporalSharpening': handled('post unsharp'),
  'NoiseReducerTemporalFilterSettings.PostTemporalSharpeningStrength': handled('unsharp amount (low/medium/high)'),
  'NoiseReducerTemporalFilterSettings.AggressiveMode': handled('approximated via Strength only (warned)'),
  'NoiseReducerTemporalFilterSettings.Speed': handled('no hqdn3d equivalent; ignored (warned)'),

  // ---- PartnerWatermarking (whole feature)
  ...unsupportedAll('PartnerWatermarking', 'NexGuard forensic watermarking is licensed Nagra technology'),
  ...unsupportedAll('NexGuardFileMarkerSettings', 'NexGuard forensic watermarking is licensed Nagra technology'),

  // ---- TimecodeBurnin
  'TimecodeBurnin.FontSize': handled('drawtext fontsize'),
  'TimecodeBurnin.Position': handled('drawtext x/y expressions'),
  'TimecodeBurnin.Prefix': handled('drawtext text prefix'),
};
