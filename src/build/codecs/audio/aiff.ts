/**
 * AIFF -> big-endian PCM (pcm_s16be / pcm_s24be / pcm_s32be).
 */
import type { AiffSettings } from '@aws-sdk/client-mediaconvert';
import { channelsArg, sampleRateArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

function pcmCodec(bitDepth: number | undefined): string {
  switch (bitDepth) {
    case 24:
      return 'pcm_s24be';
    case 32:
      return 'pcm_s32be';
    case 16:
    default:
      return 'pcm_s16be';
  }
}

export function buildAiff(
  aiffSettings: AiffSettings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const settings = aiffSettings ?? {};
  // Console defaults: 16-bit / 2 ch / 44.1 kHz (same as WAV).
  // LOW: MediaConvert AIFF BitDepth is 16/24/32. Warn on any other value rather
  // than silently mapping it to pcm_s16be.
  if (settings.BitDepth !== undefined && ![16, 24, 32].includes(settings.BitDepth)) {
    jobContext.warn(`${path}.BitDepth`, `Unexpected AIFF BitDepth ${settings.BitDepth}; falling back to pcm_s16be.`, 'note');
  }
  const codecArgs: KeyValueArg[] = [['c:a', pcmCodec(settings.BitDepth)]];
  codecArgs.push(channelsArg(settings.Channels ?? 2)!);
  codecArgs.push(sampleRateArg(settings.SampleRate ?? 44100)!);
  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'AiffSettings.BitDepth': handled('pcm_s16be/s24be/s32be (default 16)'),
  'AiffSettings.Channels': handled('-ac:a (default 2)'),
  'AiffSettings.SampleRate': handled('-ar:a (default 44100)'),
};
