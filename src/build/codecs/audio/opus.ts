/**
 * OPUS -> ffmpeg "libopus" encoder.
 *
 * libopus only supports 48000/24000/16000/12000/8000 Hz. Other sample rates
 * (e.g. 44100) are dropped with a warning so libopus can resample internally.
 */
import type { OpusSettings } from '@aws-sdk/client-mediaconvert';
import { bitrateArg, channelsArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

const OPUS_RATES = new Set([48000, 24000, 16000, 12000, 8000]);

export function buildOpus(
  opusSettings: OpusSettings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const settings = opusSettings ?? {};
  const codecArgs: KeyValueArg[] = [['c:a', 'libopus']];
  const bitrate = bitrateArg(settings.Bitrate);
  if (bitrate) codecArgs.push(bitrate);
  // Console default: 2 channels.
  codecArgs.push(channelsArg(settings.Channels ?? 2)!);
  if (settings.SampleRate) {
    if (OPUS_RATES.has(settings.SampleRate)) {
      codecArgs.push(['ar:a', String(settings.SampleRate)]);
    } else {
      jobContext.warn(
        `${path}.SampleRate`,
        `libopus only supports 48000/24000/16000/12000/8000 Hz; requested ${settings.SampleRate} Hz is omitted (libopus will resample to 48000).`,
        'partial',
      );
    }
  }
  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'OpusSettings.Bitrate': handled('-b:a'),
  'OpusSettings.Channels': handled('-ac:a (default 2)'),
  'OpusSettings.SampleRate': handled('-ar:a (only opus-native rates; others warn)'),
};
