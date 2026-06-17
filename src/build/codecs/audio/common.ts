/**
 * Shared helpers for audio codec modules.
 */
import type { JobContext } from '@build/context';
import type { KeyValueArg } from '@types';

export interface AudioCodecOut {
  codecArgs: KeyValueArg[];
  /** Audio filter steps (loudnorm, pan, etc.) applied before the encoder. */
  filters: string[];
}

/**
 * MediaConvert channel-count fields use 0 = "follow input". Any positive value
 * maps directly to `-ac:a`. Returns the KV pair or null when following input.
 */
export function channelsArg(channels: number | undefined): KeyValueArg | null {
  if (channels === undefined || channels === 0) return null;
  return ['ac:a', String(channels)];
}

/** SampleRate (Hz) -> -ar:a, skipping 0/undefined (follow input). */
export function sampleRateArg(sampleRate: number | undefined): KeyValueArg | null {
  if (sampleRate === undefined || sampleRate === 0) return null;
  return ['ar:a', String(sampleRate)];
}

/** Bitrate (bps) -> -b:a. */
export function bitrateArg(bitrate: number | undefined): KeyValueArg | null {
  if (bitrate === undefined || bitrate === 0) return null;
  return ['b:a', String(bitrate)];
}

/**
 * Number of channels implied by a MediaConvert *CodingMode* string.
 * Returns null when the mode is "auto"/"follow input" (no explicit -ac).
 */
export function codingModeChannels(mode: string | undefined): number | null {
  switch (mode) {
    case 'CODING_MODE_1_0':
      return 1;
    case 'CODING_MODE_1_1':
    case 'CODING_MODE_2_0':
      return 2;
    case 'CODING_MODE_3_2':
      return 5;
    case 'CODING_MODE_3_2_LFE':
      return 6;
    case 'CODING_MODE_5_1':
    case 'CODING_MODE_5_1_4':
      // 5.1 == 6; 5.1.4 is immersive (handled per-codec when relevant)
      return 6;
    default:
      // CODING_MODE_AUTO, AD_RECEIVER_MIX, 7_1_4, 9_1_6 etc.
      return null;
  }
}

/**
 * Dolby AC-3/E-AC-3 dmix_mode mapping for the StereoDownmix enum.
 * ffmpeg dmix_mode: notindicated|ltrt|loro|dplii.
 */
export function stereoDownmixArg(downmix: string | undefined): KeyValueArg | null {
  switch (downmix) {
    case 'LT_RT':
      return ['dmix_mode:a', 'ltrt'];
    case 'LO_RO':
      return ['dmix_mode:a', 'loro'];
    case 'DPL2':
      return ['dmix_mode:a', 'dplii'];
    case 'NOT_INDICATED':
      return ['dmix_mode:a', 'notindicated'];
    default:
      return null;
  }
}

/**
 * Warn that a Dolby DRC-profile field has no ffmpeg encoder equivalent.
 * The ffmpeg ac3/eac3 encoders expose dynamic-range *metadata* only via
 * `dialnorm`; the named compression profiles (Film/Music/Speech) are not
 * selectable, so the field is informational only here.
 */
export function warnDrcProfile(jobContext: JobContext, path: string, field: string): void {
  jobContext.warn(
    `${path}.${field}`,
    'Dolby dynamic range compression profile selection is not exposed by the ffmpeg ac3/eac3 encoders; only dialnorm metadata is configurable.',
    'partial',
  );
}
