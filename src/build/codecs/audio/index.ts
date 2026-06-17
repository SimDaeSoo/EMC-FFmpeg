/**
 * AudioCodecSettings dispatch -> per-codec ffmpeg args.
 */
import type { AudioCodec, AudioCodecSettings } from '@aws-sdk/client-mediaconvert';
import { coverage as aacCov, buildAac } from '@build/codecs/audio/aac';
import { coverage as ac3Cov, buildAc3 } from '@build/codecs/audio/ac3';
import { coverage as ac4Cov, buildAc4 } from '@build/codecs/audio/ac4';
import { coverage as aiffCov, buildAiff } from '@build/codecs/audio/aiff';
import type { AudioCodecOut } from '@build/codecs/audio/common';
import { buildEac3, coverage as eac3Cov } from '@build/codecs/audio/eac3';
import { coverage as atmosCov, buildEac3Atmos } from '@build/codecs/audio/eac3-atmos';
import { buildFlac, coverage as flacCov } from '@build/codecs/audio/flac';
import { buildMp2, coverage as mp2Cov } from '@build/codecs/audio/mp2';
import { buildMp3, coverage as mp3Cov } from '@build/codecs/audio/mp3';
import { buildOpus, coverage as opusCov } from '@build/codecs/audio/opus';
import { buildPassthrough } from '@build/codecs/audio/passthrough';
import { buildVorbis, coverage as vorbisCov } from '@build/codecs/audio/vorbis';
import { buildWav, coverage as wavCov } from '@build/codecs/audio/wav';
import type { JobContext } from '@build/context';
import { handled, type CoverageDecl } from '@registry/helpers';

export type { AudioCodecOut } from '@build/codecs/audio/common';

/** True for codecs that copy the source stream (no filters can apply). */
export function isPassthroughCodec(audioCodecSettings: AudioCodecSettings | undefined): boolean {
  return resolveCodec(audioCodecSettings) === 'PASSTHROUGH';
}

function resolveCodec(audioCodecSettings: AudioCodecSettings | undefined): AudioCodec {
  if (audioCodecSettings?.Codec) return audioCodecSettings.Codec;
  // Infer from whichever *Settings sub-object is present.
  if (audioCodecSettings?.AacSettings) return 'AAC';
  if (audioCodecSettings?.Ac3Settings) return 'AC3';
  if (audioCodecSettings?.Ac4Settings) return 'AC4';
  if (audioCodecSettings?.AiffSettings) return 'AIFF';
  if (audioCodecSettings?.Eac3AtmosSettings) return 'EAC3_ATMOS';
  if (audioCodecSettings?.Eac3Settings) return 'EAC3';
  if (audioCodecSettings?.FlacSettings) return 'FLAC';
  if (audioCodecSettings?.Mp2Settings) return 'MP2';
  if (audioCodecSettings?.Mp3Settings) return 'MP3';
  if (audioCodecSettings?.OpusSettings) return 'OPUS';
  if (audioCodecSettings?.VorbisSettings) return 'VORBIS';
  if (audioCodecSettings?.WavSettings) return 'WAV';
  return 'AAC';
}

export function buildAudioCodec(
  audioCodecSettings: AudioCodecSettings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const codec = resolveCodec(audioCodecSettings);
  switch (codec) {
    case 'AAC':
      return buildAac(audioCodecSettings?.AacSettings, jobContext, `${path}.AacSettings`);
    case 'AC3':
      return buildAc3(audioCodecSettings?.Ac3Settings, jobContext, `${path}.Ac3Settings`);
    case 'AC4':
      return buildAc4(audioCodecSettings?.Ac4Settings, jobContext, `${path}.Ac4Settings`);
    case 'AIFF':
      return buildAiff(audioCodecSettings?.AiffSettings, jobContext, `${path}.AiffSettings`);
    case 'EAC3':
      return buildEac3(audioCodecSettings?.Eac3Settings, jobContext, `${path}.Eac3Settings`);
    case 'EAC3_ATMOS':
      return buildEac3Atmos(audioCodecSettings?.Eac3AtmosSettings, jobContext, `${path}.Eac3AtmosSettings`);
    case 'FLAC':
      return buildFlac(audioCodecSettings?.FlacSettings, jobContext, `${path}.FlacSettings`);
    case 'MP2':
      return buildMp2(audioCodecSettings?.Mp2Settings, jobContext, `${path}.Mp2Settings`);
    case 'MP3':
      return buildMp3(audioCodecSettings?.Mp3Settings, jobContext, `${path}.Mp3Settings`);
    case 'OPUS':
      return buildOpus(audioCodecSettings?.OpusSettings, jobContext, `${path}.OpusSettings`);
    case 'VORBIS':
      return buildVorbis(audioCodecSettings?.VorbisSettings, jobContext, `${path}.VorbisSettings`);
    case 'WAV':
      return buildWav(audioCodecSettings?.WavSettings, jobContext, `${path}.WavSettings`);
    case 'PASSTHROUGH':
      return buildPassthrough();
    default:
      return buildAac(audioCodecSettings?.AacSettings, jobContext, `${path}.AacSettings`);
  }
}

export const coverage: CoverageDecl = {
  'AudioCodecSettings.Codec': handled('dispatched to encoder mapping'),
  'AudioCodecSettings.AacSettings': handled(),
  'AudioCodecSettings.Ac3Settings': handled(),
  'AudioCodecSettings.Ac4Settings': handled('downgraded to eac3 fallback'),
  'AudioCodecSettings.AiffSettings': handled(),
  'AudioCodecSettings.Eac3Settings': handled(),
  'AudioCodecSettings.Eac3AtmosSettings': handled('downgraded to eac3 fallback'),
  'AudioCodecSettings.FlacSettings': handled(),
  'AudioCodecSettings.Mp2Settings': handled(),
  'AudioCodecSettings.Mp3Settings': handled(),
  'AudioCodecSettings.OpusSettings': handled(),
  'AudioCodecSettings.VorbisSettings': handled(),
  'AudioCodecSettings.WavSettings': handled(),
  ...aacCov,
  ...ac3Cov,
  ...ac4Cov,
  ...aiffCov,
  ...eac3Cov,
  ...atmosCov,
  ...flacCov,
  ...mp2Cov,
  ...mp3Cov,
  ...opusCov,
  ...vorbisCov,
  ...wavCov,
};
