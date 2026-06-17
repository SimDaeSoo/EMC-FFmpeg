/**
 * WAV -> little-endian PCM (pcm_s16le / pcm_s24le / pcm_s32le).
 */
import type { WavSettings } from '@aws-sdk/client-mediaconvert';
import { channelsArg, sampleRateArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

function pcmCodec(bitDepth: number | undefined): string {
  switch (bitDepth) {
    case 24:
      return 'pcm_s24le';
    case 32:
      return 'pcm_s32le';
    case 16:
    default:
      return 'pcm_s16le';
  }
}

export function buildWav(
  wavSettings: WavSettings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const settings = wavSettings ?? {};
  // Console defaults: 16-bit / 2 ch / 44.1 kHz (sic -- not 48 kHz).
  // LOW: MediaConvert WAV BitDepth is 16/24/32. Warn on any other value rather
  // than silently mapping it to pcm_s16le.
  if (settings.BitDepth !== undefined && ![16, 24, 32].includes(settings.BitDepth)) {
    jobContext.warn(`${path}.BitDepth`, `Unexpected WAV BitDepth ${settings.BitDepth}; falling back to pcm_s16le.`, 'note');
  }
  const codecArgs: KeyValueArg[] = [['c:a', pcmCodec(settings.BitDepth)]];
  codecArgs.push(channelsArg(settings.Channels ?? 2)!);
  codecArgs.push(sampleRateArg(settings.SampleRate ?? 44100)!);

  if (settings.Format && settings.Format !== 'RIFF') {
    jobContext.warn(
      `${path}.Format`,
      'WAV RF64/Extensible selection is a muxer-level option (-rf64) and is not wired per audio stream; the default RIFF muxer is used.',
      'partial',
    );
  }
  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'WavSettings.BitDepth': handled('pcm_s16le/s24le/s32le'),
  'WavSettings.Channels': handled('-ac:a (default 2)'),
  'WavSettings.SampleRate': handled('-ar:a (default 44100)'),
  'WavSettings.Format': unsupported(
    'WAV RF64/Extensible selection is a muxer option (-rf64), not a per-stream setting',
  ),
};
