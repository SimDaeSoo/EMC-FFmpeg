/**
 * AC4 -> not available in ffmpeg.
 *
 * AC-4 encoding requires a licensed Dolby encoder. At runtime we fall back to
 * plain E-AC-3 and warn. Every Ac4Settings field is classified unsupported.
 */
import type { Ac4Settings } from '@aws-sdk/client-mediaconvert';
import { bitrateArg, codingModeChannels, sampleRateArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { unsupportedAll, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function buildAc4(
  ac4Settings: Ac4Settings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const settings = ac4Settings ?? {};
  jobContext.warn(
    path,
    'AC-4 encoding is not available in ffmpeg; downgraded to plain E-AC-3.',
    'partial',
  );
  const codecArgs: KeyValueArg[] = [['c:a', 'eac3']];
  const channels = codingModeChannels(settings.CodingMode);
  if (channels !== null) codecArgs.push(['ac:a', String(Math.min(6, channels))]);
  const bitrate = bitrateArg(settings.Bitrate);
  if (bitrate) codecArgs.push(bitrate);
  if (settings.SampleRate) codecArgs.push(sampleRateArg(settings.SampleRate)!);
  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = unsupportedAll(
  'Ac4Settings',
  'AC-4 encoding is not available in ffmpeg',
);
