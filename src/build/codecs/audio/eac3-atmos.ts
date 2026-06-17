/**
 * EAC3_ATMOS -> not available in ffmpeg.
 *
 * Dolby Atmos (E-AC-3 with JOC) encoding requires a licensed Dolby encoder.
 * At runtime we fall back to plain E-AC-3 and warn. Every Eac3AtmosSettings
 * field is therefore classified unsupported.
 */
import type { Eac3AtmosSettings } from '@aws-sdk/client-mediaconvert';
import { bitrateArg, sampleRateArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { unsupportedAll, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

const ATMOS_CHANNELS: Record<string, number> = {
  CODING_MODE_5_1_4: 6,
  CODING_MODE_7_1_4: 8,
  CODING_MODE_9_1_6: 10,
};

export function buildEac3Atmos(
  eac3AtmosSettings: Eac3AtmosSettings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const settings = eac3AtmosSettings ?? {};
  jobContext.warn(
    path,
    'Dolby Atmos (E-AC-3 JOC) encoding is not available in ffmpeg; downgraded to plain E-AC-3 (object audio is lost).',
    'partial',
  );
  const codecArgs: KeyValueArg[] = [['c:a', 'eac3']];
  // Best-effort bed channel count so the fallback is at least plausible.
  const channels = ATMOS_CHANNELS[settings.CodingMode ?? ''];
  // ffmpeg eac3 supports up to 5.1; clamp immersive layouts down to 5.1.
  if (channels) codecArgs.push(['ac:a', String(Math.min(6, channels))]);
  const bitrate = bitrateArg(settings.Bitrate);
  if (bitrate) codecArgs.push(bitrate);
  if (settings.SampleRate) codecArgs.push(sampleRateArg(settings.SampleRate)!);
  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = unsupportedAll(
  'Eac3AtmosSettings',
  'Dolby Atmos (E-AC-3 JOC) encoding requires a licensed Dolby encoder; not available in ffmpeg',
);
