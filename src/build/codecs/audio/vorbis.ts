/**
 * VORBIS -> ffmpeg "libvorbis" encoder.
 */
import type { VorbisSettings } from '@aws-sdk/client-mediaconvert';
import { channelsArg, sampleRateArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function buildVorbis(
  vorbisSettings: VorbisSettings | undefined,
  _jobContext: JobContext,
  _path: string,
): AudioCodecOut {
  const settings = vorbisSettings ?? {};
  const codecArgs: KeyValueArg[] = [['c:a', 'libvorbis']];
  const channelArg = channelsArg(settings.Channels);
  if (channelArg) codecArgs.push(channelArg);
  if (settings.SampleRate) codecArgs.push(sampleRateArg(settings.SampleRate)!);
  // VbrQuality -1 (lowest) .. 10 (highest) maps directly to libvorbis -q:a.
  if (settings.VbrQuality !== undefined) {
    codecArgs.push(['q:a', String(Math.max(-1, Math.min(10, settings.VbrQuality)))]);
  }
  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'VorbisSettings.Channels': handled('-ac:a'),
  'VorbisSettings.SampleRate': handled('-ar:a'),
  'VorbisSettings.VbrQuality': handled('-1..10 -> -q:a'),
};
