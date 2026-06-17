/**
 * Shared helpers for the per-codec framerate / PAR / interlace fields that
 * repeat across every video codec settings interface.
 */
import type { JobContext } from '@build/context';
import type { KeyValueArg } from '@types';

export interface FramerateFields {
  FramerateControl?: string;
  FramerateConversionAlgorithm?: string;
  FramerateNumerator?: number;
  FramerateDenominator?: number;
}

export interface FramerateOut {
  filters: string[];
  codecArgs: KeyValueArg[];
  /** resolved fps as numerator/denominator string, if specified */
  fps?: string;
}

export function framerateArgs(framerateFields: FramerateFields, jobContext: JobContext, path: string): FramerateOut {
  const result: FramerateOut = { filters: [], codecArgs: [] };
  if (
    framerateFields.FramerateControl === 'SPECIFIED' ||
    (framerateFields.FramerateNumerator && framerateFields.FramerateControl !== 'INITIALIZE_FROM_SOURCE')
  ) {
    const numerator = framerateFields.FramerateNumerator ?? 30;
    const denominator = framerateFields.FramerateDenominator ?? 1;
    const fps = `${numerator}/${denominator}`;
    result.fps = fps;
    // Skip the frame-rate filter when the source ALREADY runs at exactly this
    // rate. A same-rate SPECIFIED request still inserts fps/framerate, which
    // re-times the stream and rounds the final partial frame — so ffmpeg emits
    // one more/fewer tail frame than MediaConvert (output duration ±1 frame)
    // for no conversion benefit. Dropping it when there is nothing to convert
    // removes that drift.
    //
    // Guards keep this conservative: only when the timeline fps came from a real
    // probe (not the assumeFramerate default) AND matches the target exactly.
    // Genuine FRC (e.g. 30 -> 30000/1001, |Δ|≈0.03) stays above the threshold and
    // keeps the filter; an unprobed source keeps it too. A clean exact match also
    // implies a CFR source (probe fps is avg_frame_rate), so a VFR source is not
    // left unconformed in practice. result.fps is still returned for GOP-in-
    // seconds math; only the redundant filter is omitted.
    const targetFps = numerator / denominator;
    const sourceAlreadyAtTarget = jobContext.timelineFpsFromProbe && Math.abs(jobContext.timelineFps - targetFps) < 0.01;
    if (!sourceAlreadyAtTarget) {
      switch (framerateFields.FramerateConversionAlgorithm) {
        case 'INTERPOLATE':
          result.filters.push(`framerate=fps=${fps}`);
          break;
        case 'FRAMEFORMER':
        case 'MAINTAIN_FRAME_COUNT': // frameformer-family
          result.filters.push(`minterpolate=fps=${fps}:mi_mode=mci`);
          jobContext.warn(`${path}.FramerateConversionAlgorithm`, 'FRAMEFORMER approximated with minterpolate (motion-compensated).');
          break;
        case 'DUPLICATE_DROP':
        default:
          result.filters.push(`fps=${fps}`);
          break;
      }
    }
  }
  return result;
}

export interface ParFields {
  ParControl?: string;
  ParNumerator?: number;
  ParDenominator?: number;
}

export function parArgs(parFields: ParFields): string[] {
  if (parFields.ParControl === 'SPECIFIED' && parFields.ParNumerator && parFields.ParDenominator) {
    return [`setsar=${parFields.ParNumerator}/${parFields.ParDenominator}`];
  }
  return [];
}

export interface InterlaceFields {
  InterlaceMode?: string;
  Telecine?: string;
  ScanTypeConversionMode?: string;
}

export interface InterlaceOptions {
  /**
   * When true, skip the MPEG-style `-flags +ildct+ilme` encoder hints.
   * Use for frame-based codecs (ProRes, VC3, AVC-Intra, XAVC, uncompressed)
   * where interlacing is signalled via container field-order flags only;
   * these codecs do not perform field-pair DCT and applying the MPEG flags
   * causes comb artifacts on thin horizontal edges (e.g. text).
   * MPEG-2, H.264, H.265 leave this false (default).
   */
  skipDctFlags?: boolean;
}

export function interlaceArgs(
  interlaceFields: InterlaceFields,
  jobContext: JobContext,
  path: string,
  options: InterlaceOptions = {},
): { filters: string[]; codecArgs: KeyValueArg[] } {
  const filters: string[] = [];
  const codecArgs: KeyValueArg[] = [];
  const dctFlags = options.skipDctFlags ? [] : ([['flags:v', '+ildct+ilme']] as KeyValueArg[]);
  switch (interlaceFields.InterlaceMode) {
    // MediaConvert keeps the frame rate when converting progressive sources
    // to interlaced output (each frame is encoded as a field pair). The
    // tinterlace weave modes would HALVE the frame rate, so only the field
    // flags + interlaced encoding flags are emitted here.
    case 'TOP_FIELD':
      filters.push('setfield=tff');
      codecArgs.push(...dctFlags, ['top:v', '1']);
      break;
    case 'BOTTOM_FIELD':
      filters.push('setfield=bff');
      codecArgs.push(...dctFlags, ['top:v', '0']);
      break;
    case 'FOLLOW_TOP_FIELD':
    case 'FOLLOW_BOTTOM_FIELD':
      jobContext.warn(`${path}.InterlaceMode`, 'FOLLOW_*_FIELD depends on source scan type; emitting interlaced encode flags only.');
      codecArgs.push(...dctFlags);
      break;
    // PROGRESSIVE: default
  }
  if (interlaceFields.Telecine === 'HARD') filters.push('telecine=pattern=23');
  else if (interlaceFields.Telecine === 'SOFT') {
    jobContext.warn(
      `${path}.Telecine`,
      'SOFT telecine (repeat flags only) is encoder-dependent; ffmpeg applies hard telecine or none. Skipped.',
      'partial',
    );
  }
  if (interlaceFields.ScanTypeConversionMode === 'INTERLACED_OPTIMIZE') {
    jobContext.warn(
      `${path}.ScanTypeConversionMode`,
      'INTERLACED_OPTIMIZE hint has no ffmpeg equivalent; standard interlacing applied.',
      'note',
    );
  }
  return { filters, codecArgs };
}
