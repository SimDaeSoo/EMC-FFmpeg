/**
 * FLAC -> ffmpeg "flac" encoder.
 *
 * The flac encoder accepts s16 and s32 sample formats. 16-bit -> s16; 24-bit
 * and 32-bit -> s32 (FLAC stores 17..32-bit samples in the s32 container, the
 * bits_per_raw_sample is derived from the input).
 */
import type { FlacSettings } from '@aws-sdk/client-mediaconvert';
import { channelsArg, sampleRateArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function buildFlac(flacSettings: FlacSettings | undefined, jobContext: JobContext, path: string): AudioCodecOut {
  const settings = flacSettings ?? {};
  const codecArgs: KeyValueArg[] = [['c:a', 'flac']];
  // Console defaults: 16-bit / 2 ch / 48 kHz.
  // LOW: MediaConvert FLAC BitDepth is 16 or 24. Warn on any other value so an
  // unexpected depth that we map to s16/s32 does not silently change quality.
  if (settings.BitDepth !== undefined && settings.BitDepth !== 16 && settings.BitDepth !== 24) {
    jobContext.warn(
      `${path}.BitDepth`,
      `Unexpected FLAC BitDepth ${settings.BitDepth}; mapped to ${settings.BitDepth <= 16 ? 's16' : 's32'}.`,
      'note',
    );
  }
  codecArgs.push(['sample_fmt:a', (settings.BitDepth ?? 16) <= 16 ? 's16' : 's32']);
  codecArgs.push(channelsArg(settings.Channels ?? 2)!);
  codecArgs.push(sampleRateArg(settings.SampleRate ?? 48000)!);
  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'FlacSettings.BitDepth': handled('-sample_fmt:a s16/s32 (default 16)'),
  'FlacSettings.Channels': handled('-ac:a (default 2)'),
  'FlacSettings.SampleRate': handled('-ar:a (default 48000)'),
};
