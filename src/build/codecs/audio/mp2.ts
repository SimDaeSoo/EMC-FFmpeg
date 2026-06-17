/**
 * MP2 -> native ffmpeg "mp2" encoder (MPEG audio layer 2).
 */
import type { Mp2Settings } from '@aws-sdk/client-mediaconvert';
import { bitrateArg, channelsArg, sampleRateArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function buildMp2(
  mp2Settings: Mp2Settings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const settings = mp2Settings ?? {};
  const codecArgs: KeyValueArg[] = [['c:a', 'mp2']];
  // Console defaults: 192 kbps / 2 ch / 48 kHz.
  codecArgs.push(bitrateArg(settings.Bitrate ?? 192000)!);
  codecArgs.push(channelsArg(settings.Channels ?? 2)!);
  codecArgs.push(sampleRateArg(settings.SampleRate ?? 48000)!);
  if (settings.AudioDescriptionMix === 'BROADCASTER_MIXED_AD') {
    jobContext.warn(
      `${path}.AudioDescriptionMix`,
      'Broadcaster-mixed AD signaling (audio_type=3) cannot be written by ffmpeg; channels are passed through unchanged.',
      'partial',
    );
  }
  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'Mp2Settings.Bitrate': handled('-b:a (default 192000)'),
  'Mp2Settings.Channels': handled('-ac:a'),
  'Mp2Settings.SampleRate': handled('-ar:a'),
  'Mp2Settings.AudioDescriptionMix': unsupported(
    'broadcaster-mixed AD signaling sets the MPEG audio_type descriptor; ffmpeg cannot write this metadata',
  ),
};
