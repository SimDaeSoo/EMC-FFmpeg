/**
 * AC3 -> native ffmpeg "ac3" encoder (ATSC A/52).
 */
import type { Ac3Settings } from '@aws-sdk/client-mediaconvert';
import {
  bitrateArg,
  codingModeChannels,
  sampleRateArg,
  warnDrcProfile,
  type AudioCodecOut,
} from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

/** Ac3BitstreamMode -> ATSC bsmod numeric value used by ffmpeg's -bsid? No.
 * ffmpeg's ac3 encoder has no bitstream-mode option; tracked as unsupported.
 */

/**
 * M9: coding-mode-dependent default AC-3/E-AC-3 bitrate (bps) used when the job
 * omits Bitrate. 1.0 mono -> 96k, 2.0/1+1 stereo -> 192k, 3.2 (5.1) -> 384k.
 */
function defaultAc3Bitrate(codingMode: string | undefined): number {
  switch (codingMode) {
    case 'CODING_MODE_1_0':
      return 96000;
    case 'CODING_MODE_3_2_LFE':
      return 384000;
    default:
      // CODING_MODE_2_0 / CODING_MODE_1_1 (and AUTO/unset stereo default)
      return 192000;
  }
}

export function buildAc3(
  ac3Settings: Ac3Settings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const settings = ac3Settings ?? {};
  const codecArgs: KeyValueArg[] = [['c:a', 'ac3']];

  const codingMode = settings.CodingMode ?? 'CODING_MODE_2_0'; // console default
  const channels = codingModeChannels(codingMode);
  if (channels !== null) codecArgs.push(['ac:a', String(channels)]);

  // M9: MediaConvert applies a coding-mode-dependent default bitrate when
  // Bitrate is omitted (mono 96k, stereo 192k, 5.1 384k). ffmpeg's ac3 encoder
  // would otherwise pick its own default, diverging from MediaConvert.
  const bitrate = bitrateArg(settings.Bitrate ?? defaultAc3Bitrate(codingMode));
  if (bitrate) codecArgs.push(bitrate);

  // SampleRate is documented as always 48000, but pass it through when set.
  if (settings.SampleRate) codecArgs.push(sampleRateArg(settings.SampleRate)!);

  // dialnorm: ffmpeg accepts -31..-1. MediaConvert uses positive magnitude
  // (1..31) representing dB below full scale; ffmpeg wants the negative dB.
  if (settings.Dialnorm !== undefined) {
    const dialnorm = settings.Dialnorm > 0 ? -settings.Dialnorm : settings.Dialnorm;
    codecArgs.push(['dialnorm:a', String(Math.max(-31, Math.min(-1, dialnorm)))]);
  }

  // DRC profiles: not configurable on the ffmpeg encoder (metadata only).
  if (settings.DynamicRangeCompressionLine) warnDrcProfile(jobContext, path, 'DynamicRangeCompressionLine');
  if (settings.DynamicRangeCompressionRf) warnDrcProfile(jobContext, path, 'DynamicRangeCompressionRf');
  if (settings.DynamicRangeCompressionProfile) warnDrcProfile(jobContext, path, 'DynamicRangeCompressionProfile');

  if (settings.LfeFilter === 'ENABLED') {
    jobContext.warn(
      `${path}.LfeFilter`,
      'The 120 Hz LFE lowpass filter is applied internally by Dolby encoders and is not exposed by the ffmpeg ac3 encoder.',
      'partial',
    );
  }
  if (settings.MetadataControl === 'FOLLOW_INPUT') {
    jobContext.warn(
      `${path}.MetadataControl`,
      'FOLLOW_INPUT Dolby metadata passthrough is a no-op: ffmpeg re-encodes from PCM and writes static metadata only.',
      'note',
    );
  }

  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'Ac3Settings.Bitrate': handled('-b:a (coding-mode default 96k/192k/384k when omitted)'),
  'Ac3Settings.CodingMode': handled('-ac:a (1/2/6)'),
  'Ac3Settings.Dialnorm': handled('-dialnorm:a'),
  'Ac3Settings.SampleRate': handled('-ar:a'),
  'Ac3Settings.DynamicRangeCompressionLine': handled('no encoder option; warns (metadata-only)'),
  'Ac3Settings.DynamicRangeCompressionRf': handled('no encoder option; warns (metadata-only)'),
  'Ac3Settings.DynamicRangeCompressionProfile': handled('no encoder option; warns (metadata-only)'),
  'Ac3Settings.LfeFilter': handled('LFE lowpass is internal to the encoder; warns'),
  'Ac3Settings.MetadataControl': handled('FOLLOW_INPUT is a no-op after PCM re-encode'),
  'Ac3Settings.BitstreamMode': unsupported(
    'AC-3 bitstream mode (bsmod) is not exposed by the ffmpeg ac3 encoder',
  ),
};
