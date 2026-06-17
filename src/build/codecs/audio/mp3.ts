/**
 * MP3 -> ffmpeg "libmp3lame" encoder.
 */
import type { Mp3Settings } from '@aws-sdk/client-mediaconvert';
import { bitrateArg, channelsArg, sampleRateArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function buildMp3(
  mp3Settings: Mp3Settings | undefined,
  _jobContext: JobContext,
  _path: string,
): AudioCodecOut {
  const settings = mp3Settings ?? {};
  const codecArgs: KeyValueArg[] = [['c:a', 'libmp3lame']];
  // Console defaults: CBR 192 kbps / 2 ch / 48 kHz / VBR quality 2.
  codecArgs.push(channelsArg(settings.Channels ?? 2)!);
  codecArgs.push(sampleRateArg(settings.SampleRate ?? 48000)!);

  if (settings.RateControlMode === 'VBR') {
    // VbrQuality 0 (best) .. 9 (worst) maps directly to libmp3lame -q:a.
    const vbrQuality = settings.VbrQuality ?? 2;
    codecArgs.push(['q:a', String(Math.max(0, Math.min(9, vbrQuality)))]);
  } else {
    // RateControlMode default CBR
    codecArgs.push(bitrateArg(settings.Bitrate ?? 192000)!);
  }
  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'Mp3Settings.Bitrate': handled('-b:a (CBR; default 192000)'),
  'Mp3Settings.Channels': handled('-ac:a (default 2)'),
  'Mp3Settings.RateControlMode': handled('VBR -> -q:a, CBR (default) -> -b:a'),
  'Mp3Settings.SampleRate': handled('-ar:a (default 48000)'),
  'Mp3Settings.VbrQuality': handled('0..9 -> -q:a (default 2)'),
};
