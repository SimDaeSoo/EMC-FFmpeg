/**
 * EAC3 -> native ffmpeg "eac3" encoder (ATSC A/52 E-AC-3).
 *
 * The ffmpeg eac3 encoder shares the ac3 metadata options: dialnorm,
 * dmix_mode, ltrt/loro center+surround mix levels, dsur_mode, dsurex_mode.
 */
import type { Eac3Settings } from '@aws-sdk/client-mediaconvert';
import {
  bitrateArg,
  codingModeChannels,
  sampleRateArg,
  stereoDownmixArg,
  warnDrcProfile,
  type AudioCodecOut,
} from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

/**
 * Convert a MediaConvert mix-level dB value to the linear coefficient that
 * ffmpeg's ltrt/loro mix-level options accept (valid range 0..2, -1 = auto).
 * -60 dB (mute) clamps to 0.
 */
function mixLevelToLinear(decibels: number | undefined): string | null {
  if (decibels === undefined) return null;
  if (decibels <= -60) return '0';
  const linear = Math.pow(10, decibels / 20);
  return Math.max(0, Math.min(2, linear)).toFixed(4);
}

/**
 * M9: coding-mode-dependent default E-AC-3 bitrate (bps) used when Bitrate is
 * omitted, keyed by resolved channel count: mono 96k, stereo 192k, 5.x 384k.
 */
function defaultEac3Bitrate(channels: number | null): number {
  if (channels === 1) return 96000;
  if ((channels ?? 0) >= 5) return 384000;
  return 192000; // stereo / unknown
}

export function buildEac3(
  eac3Settings: Eac3Settings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const settings = eac3Settings ?? {};
  const codecArgs: KeyValueArg[] = [['c:a', 'eac3']];

  // Console default: CODING_MODE_3_2 with LfeControl=LFE -> 5.1 output.
  const mode = settings.CodingMode ?? 'CODING_MODE_3_2';
  let channels = codingModeChannels(mode);
  // 3/2 content resolves to 5.0 (NO_LFE) or 5.1; LfeControl default is LFE.
  if (mode === 'CODING_MODE_3_2') channels = settings.LfeControl === 'NO_LFE' ? 5 : 6;
  if (channels !== null) codecArgs.push(['ac:a', String(channels)]);
  // M10: treat anything with >=5 channels (3/2, with or without LFE) as
  // surround so the -3 dB mix-level defaults apply; conversely, mix levels are
  // meaningless for mono/stereo output and must not be emitted there.
  const surround = (channels ?? 0) >= 5;

  // M9: MediaConvert applies a coding-mode-dependent default bitrate when
  // Bitrate is omitted (mono 96k, stereo 192k, 5.1 384k). Without this ffmpeg
  // picks its own default and diverges from MediaConvert.
  const bitrate = bitrateArg(settings.Bitrate ?? defaultEac3Bitrate(channels));
  if (bitrate) codecArgs.push(bitrate);
  if (settings.SampleRate) codecArgs.push(sampleRateArg(settings.SampleRate)!);

  if (settings.Dialnorm !== undefined) {
    const dialnorm = settings.Dialnorm > 0 ? -settings.Dialnorm : settings.Dialnorm;
    codecArgs.push(['dialnorm:a', String(Math.max(-31, Math.min(-1, dialnorm)))]);
  }

  // Stereo downmix preference.
  const downmixArg = stereoDownmixArg(settings.StereoDownmix);
  if (downmixArg) codecArgs.push(downmixArg);

  // Mix levels (Lt/Rt and Lo/Ro), converted dB -> linear coefficient.
  // Console default for 3/2 content: -3 dB on all four. M10: only meaningful for
  // surround output, so skip entirely for mono/stereo modes (even if the job
  // supplies values, they have no effect on a 2-channel downmix source).
  if (surround) {
    const mixDefault = -3;
    const ltrtCenter = mixLevelToLinear(settings.LtRtCenterMixLevel ?? mixDefault);
    if (ltrtCenter !== null) codecArgs.push(['ltrt_cmixlev:a', ltrtCenter]);
    const ltrtSurround = mixLevelToLinear(settings.LtRtSurroundMixLevel ?? mixDefault);
    if (ltrtSurround !== null) codecArgs.push(['ltrt_surmixlev:a', ltrtSurround]);
    const loroCenter = mixLevelToLinear(settings.LoRoCenterMixLevel ?? mixDefault);
    if (loroCenter !== null) codecArgs.push(['loro_cmixlev:a', loroCenter]);
    const loroSurround = mixLevelToLinear(settings.LoRoSurroundMixLevel ?? mixDefault);
    if (loroSurround !== null) codecArgs.push(['loro_surmixlev:a', loroSurround]);
  } else if (
    settings.LtRtCenterMixLevel !== undefined || settings.LtRtSurroundMixLevel !== undefined ||
    settings.LoRoCenterMixLevel !== undefined || settings.LoRoSurroundMixLevel !== undefined
  ) {
    jobContext.warn(
      `${path}`,
      'Lt/Rt and Lo/Ro mix levels apply only to surround (3/2) output; ignored for this mono/stereo coding mode.',
      'note',
    );
  }

  // Dolby Surround / Surround EX signaling.
  if (settings.SurroundMode === 'ENABLED') codecArgs.push(['dsur_mode:a', 'on']);
  else if (settings.SurroundMode === 'DISABLED') codecArgs.push(['dsur_mode:a', 'off']);
  if (settings.SurroundExMode === 'ENABLED') codecArgs.push(['dsurex_mode:a', 'on']);
  else if (settings.SurroundExMode === 'DISABLED') codecArgs.push(['dsurex_mode:a', 'off']);

  // DRC profiles: metadata-only on the ffmpeg encoder. MediaConvert defaults
  // both to FILM_STANDARD even when omitted.
  if (settings.DynamicRangeCompressionLine) warnDrcProfile(jobContext, path, 'DynamicRangeCompressionLine');
  if (settings.DynamicRangeCompressionRf) warnDrcProfile(jobContext, path, 'DynamicRangeCompressionRf');
  if (!settings.DynamicRangeCompressionLine && !settings.DynamicRangeCompressionRf) {
    jobContext.warn(
      path,
      'MediaConvert applies FILM_STANDARD DRC metadata (line + RF) by default; the ffmpeg eac3 encoder does not write DRC profiles.',
      'note',
    );
  }

  if (settings.MetadataControl === 'FOLLOW_INPUT') {
    jobContext.warn(
      `${path}.MetadataControl`,
      'FOLLOW_INPUT Dolby metadata passthrough is a no-op: ffmpeg re-encodes from PCM and writes static metadata only.',
      'note',
    );
  }

  // Surround-channel post-processing / LFE shaping: not exposed by ffmpeg.
  if (settings.AttenuationControl === 'ATTENUATE_3_DB') {
    jobContext.warn(
      `${path}.AttenuationControl`,
      'The 3 dB surround attenuation for 3/2 content is not exposed by the ffmpeg eac3 encoder.',
      'partial',
    );
  }
  // Console default is SHIFT_90_DEGREES; only NO_SHIFT matches ffmpeg.
  if (surround && (settings.PhaseControl ?? 'SHIFT_90_DEGREES') === 'SHIFT_90_DEGREES') {
    jobContext.warn(
      `${path}.PhaseControl`,
      'Surround channel 90-degree phase shift (MediaConvert default for 3/2) is not exposed by the ffmpeg eac3 encoder.',
      'partial',
    );
  }
  if (settings.DcFilter === 'ENABLED') {
    jobContext.warn(
      `${path}.DcFilter`,
      'The DC highpass filter is not exposed by the ffmpeg eac3 encoder; insert a highpass audio filter manually if required.',
      'partial',
    );
  }
  if (settings.LfeFilter === 'ENABLED') {
    jobContext.warn(
      `${path}.LfeFilter`,
      'The 120 Hz LFE lowpass filter is internal to Dolby encoders and is not exposed by the ffmpeg eac3 encoder.',
      'partial',
    );
  }
  if (settings.PassthroughControl === 'WHEN_POSSIBLE') {
    jobContext.warn(
      `${path}.PassthroughControl`,
      'Dynamic DD+ passthrough is not available; use -c:a copy explicitly to pass DD+ through.',
      'partial',
    );
  }

  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'Eac3Settings.Bitrate': handled('-b:a (coding-mode default 96k/192k/384k when omitted)'),
  'Eac3Settings.CodingMode': handled('-ac:a (default 3/2 + LFE -> 6ch)'),
  'Eac3Settings.Dialnorm': handled('-dialnorm:a'),
  'Eac3Settings.SampleRate': handled('-ar:a'),
  'Eac3Settings.StereoDownmix': handled('-dmix_mode:a'),
  'Eac3Settings.LtRtCenterMixLevel': handled('-ltrt_cmixlev:a (dB->linear)'),
  'Eac3Settings.LtRtSurroundMixLevel': handled('-ltrt_surmixlev:a (dB->linear)'),
  'Eac3Settings.LoRoCenterMixLevel': handled('-loro_cmixlev:a (dB->linear)'),
  'Eac3Settings.LoRoSurroundMixLevel': handled('-loro_surmixlev:a (dB->linear)'),
  'Eac3Settings.SurroundMode': handled('-dsur_mode:a on/off'),
  'Eac3Settings.SurroundExMode': handled('-dsurex_mode:a on/off'),
  'Eac3Settings.DynamicRangeCompressionLine': handled('no encoder option; warns (metadata-only)'),
  'Eac3Settings.DynamicRangeCompressionRf': handled('no encoder option; warns (metadata-only)'),
  'Eac3Settings.MetadataControl': handled('FOLLOW_INPUT is a no-op after PCM re-encode'),
  'Eac3Settings.AttenuationControl': handled('not exposed by encoder; warns'),
  'Eac3Settings.PhaseControl': handled('NO_SHIFT matches ffmpeg; default SHIFT_90_DEGREES warns'),
  'Eac3Settings.DcFilter': handled('not exposed by encoder; warns'),
  'Eac3Settings.LfeFilter': handled('internal to encoder; warns'),
  'Eac3Settings.LfeControl': handled('LFE toggle for 3/2 -> -ac 5/6'),
  'Eac3Settings.PassthroughControl': handled('dynamic passthrough unavailable; warns'),
  'Eac3Settings.BitstreamMode': unsupported(
    'bsmod is not exposed by the ffmpeg eac3 encoder; it always writes Complete Main (the MediaConvert default)',
  ),
};
